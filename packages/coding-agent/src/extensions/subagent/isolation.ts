/**
 * OS-level isolation primitives for spawned Pi RPC workers:
 * - `seatbelt`: macOS `sandbox-exec` kernel confinement locked to the worker workspace + LAN DeepSeek V4.1 endpoint
 * - `docker`: hardened container execution with read-only rootfs and explicit workspace/socket bind mounts
 * - `process`: scrubbed-environment detached process group fallback
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { getRpcEntryPath, isBunBinary } from "../../config.ts";
import { parseDeepSeekEndpointAddress, resolveDeepSeekServerUrl } from "../deepseek-local/client.ts";
import type { IsolationTier, NetworkPolicy } from "./types.ts";

export interface IsolationLaunchCommand {
	command: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	tier: IsolationTier;
	/** Generated Seatbelt policy text (when tier === "seatbelt"), written to a temp file by the launcher. */
	seatbeltProfile?: string;
}

export interface SeatbeltProfileOptions {
	cwd: string;
	readOnly: boolean;
	writablePaths: string[];
	unixSocketPath?: string;
	networkPolicy: NetworkPolicy;
	inferenceHost: string;
	inferencePort: number;
	extraReadPaths?: string[];
}

export interface BuildIsolationOptions {
	tier: IsolationTier;
	cwd: string;
	sessionDir: string;
	readOnly: boolean;
	networkPolicy: NetworkPolicy;
	rpcArgs: string[];
	workerEnv: Record<string, string>;
	unixSocketPath?: string;
	inferenceServerUrl?: string;
	dockerImage?: string;
	seatbeltProfilePath?: string;
}

const DEFAULT_DOCKER_IMAGE = "pi-worker:latest";

/** Environment variables safe to forward into isolated workers. */
const SAFE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TZ",
	"NO_COLOR",
	"FORCE_COLOR",
	"NODE_OPTIONS",
	"NODE_COMPILE_CACHE",
	"PI_DEEPSEEK_BASE_URL",
	"PI_PACKAGE_DIR",
	"PI_OFFLINE",
] as const;

/** Escape a path literal for Apple Seatbelt Scheme syntax. */
function sbQuote(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Resolve realpath when the path exists so macOS `/var` -> `/private/var` symlinks match Seatbelt rules. */
function canonicalizeForSeatbelt(targetPath: string): string {
	const abs = resolve(targetPath);
	try {
		return realpathSync(abs);
	} catch {
		const parent = dirname(abs);
		if (parent !== abs) {
			try {
				return resolve(realpathSync(parent), abs.slice(parent.length + 1));
			} catch {
				return abs;
			}
		}
		return abs;
	}
}

/** Return true when macOS `/usr/bin/sandbox-exec` is available on this host. */
export function isSeatbeltAvailable(): boolean {
	return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
}

/** Pick the strongest locally available default isolation tier. */
export function resolveDefaultIsolationTier(): IsolationTier {
	const envOverride = process.env.PI_ISOLATION_TIER?.trim().toLowerCase();
	if (envOverride === "seatbelt" || envOverride === "docker" || envOverride === "process") {
		return envOverride;
	}
	return isSeatbeltAvailable() ? "seatbelt" : "process";
}

/**
 * Scrub the host environment down to a strict allowlist plus explicit worker variables,
 * preventing accidental leakage of unrelated cloud/SSH/API secrets into worker subprocesses.
 */
export function scrubWorkerEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extras: Record<string, string> = {},
): Record<string, string> {
	const scrubbed: Record<string, string> = {};
	for (const key of SAFE_ENV_KEYS) {
		const value = baseEnv[key];
		if (typeof value === "string") {
			scrubbed[key] = value;
		}
	}
	for (const [key, value] of Object.entries(extras)) {
		scrubbed[key] = value;
	}
	return scrubbed;
}

/**
 * Generate a macOS Seatbelt (`.sb`) profile for kernel-enforced worker isolation:
 * - Denies writes everywhere by default; permits writes strictly inside `writablePaths` (worktree, session dir, `/tmp`).
 * - Blocks reads of sensitive host credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`).
 * - Locks network egress to the local DeepSeek V4.1 server (`192.168.50.176:8000`) when `networkPolicy === "inference-only"`.
 */
export function generateSeatbeltProfile(options: SeatbeltProfileOptions): string {
	const home = canonicalizeForSeatbelt(homedir());
	const sensitiveDirs = [
		`${home}/.ssh`,
		`${home}/.aws`,
		`${home}/.gnupg`,
		`${home}/.kube`,
		`${home}/.docker`,
		`${home}/.netrc`,
	];

	const lines: string[] = [
		"(version 1)",
		"(deny default)",
		"; Allow basic process execution, signals within self, sysctl, and Mach lookups needed by Node/V8",
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow signal (target self))",
		"(allow process-info* (target self))",
		"(allow sysctl-read)",
		"(allow mach-lookup)",
		"(allow ipc-posix-shm*)",
		"(allow file-read-metadata)",
		"(allow file-ioctl)",
		"(allow system-socket)",
		"",
		"; Allow reading filesystem generally, then deny sensitive host credential paths",
		"(allow file-read*)",
		...sensitiveDirs.map((dir) => `(deny file-read* (subpath ${sbQuote(dir)}))`),
		"",
		"; Deny all writes by default; allow only explicitly scoped worker paths",
		'(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/.*"))',
	];

	const uniqueWritable = new Set<string>();
	for (const rawPath of options.writablePaths) {
		uniqueWritable.add(resolve(rawPath));
		uniqueWritable.add(canonicalizeForSeatbelt(rawPath));
	}
	for (const writablePath of uniqueWritable) {
		lines.push(`(allow file-write* (subpath ${sbQuote(writablePath)}))`);
	}

	if (options.unixSocketPath) {
		const rawSock = resolve(options.unixSocketPath);
		const canonSock = canonicalizeForSeatbelt(options.unixSocketPath);
		lines.push("");
		lines.push("; Allow authenticated IPC to host swarm blackboard socket only");
		lines.push(`(allow network-outbound (remote unix-socket (literal ${sbQuote(rawSock)})))`);
		if (canonSock !== rawSock) {
			lines.push(`(allow network-outbound (remote unix-socket (literal ${sbQuote(canonSock)})))`);
		}
		lines.push(`(allow file-write* (literal ${sbQuote(rawSock)}))`);
		if (canonSock !== rawSock) {
			lines.push(`(allow file-write* (literal ${sbQuote(canonSock)}))`);
		}
	}

	lines.push("");
	if (options.networkPolicy === "full") {
		lines.push("; Network policy: full outbound");
		lines.push("(allow network-outbound)");
		lines.push("(allow network-inbound (local ip))");
		lines.push("(allow network-bind (local ip))");
	} else if (options.networkPolicy === "inference-only") {
		lines.push(
			`; Network policy: port-locked to inference endpoint ${options.inferenceHost}:${options.inferencePort}`,
		);
		// macOS Seatbelt only accepts "localhost" or "*" as the host component of (remote tcp "host:port").
		// Keeping DNS (53), HTTP (80), HTTPS (443), and SSH (22) denied prevents public internet egress.
		const isLocalhost = options.inferenceHost === "localhost" || options.inferenceHost === "127.0.0.1";
		const isIpLiteral = /^[0-9.]+$/.test(options.inferenceHost) || options.inferenceHost.includes(":");
		if (isLocalhost) {
			lines.push(`(allow network-outbound (remote tcp "localhost:${options.inferencePort}"))`);
		} else if (isIpLiteral) {
			lines.push(`(allow network-outbound (remote tcp "*:${options.inferencePort}"))`);
		} else {
			lines.push('(allow network-outbound (remote udp "*:53"))');
			lines.push('(allow network-outbound (remote tcp "*:53"))');
			lines.push(`(allow network-outbound (remote tcp "*:${options.inferencePort}"))`);
		}
	} else {
		lines.push("; Network policy: none (all IP networking denied)");
	}

	return `${lines.join("\n")}\n`;
}

/** Build the concrete spawn command, arguments, and scrubbed environment for a worker. */
export function buildIsolationLaunchCommand(options: BuildIsolationOptions): IsolationLaunchCommand {
	const endpoint = parseDeepSeekEndpointAddress(options.inferenceServerUrl ?? resolveDeepSeekServerUrl());
	const env = scrubWorkerEnv(process.env, {
		PI_DEEPSEEK_BASE_URL: endpoint.baseUrl,
		...options.workerEnv,
	});

	if (options.tier === "docker") {
		const image = options.dockerImage ?? process.env.PI_SWARM_DOCKER_IMAGE ?? DEFAULT_DOCKER_IMAGE;
		const mountMode = options.readOnly ? "ro" : "rw";
		const dockerArgs: string[] = [
			"run",
			"--rm",
			"-i",
			"--cap-drop",
			"ALL",
			"--security-opt",
			"no-new-privileges",
			"--read-only",
			"--tmpfs",
			"/tmp:rw,noexec,nosuid,size=256m",
			"--workdir",
			"/workspace",
			"-v",
			`${resolve(options.cwd)}:/workspace:${mountMode}`,
			"-v",
			`${resolve(options.sessionDir)}:/run/pi-session:rw`,
		];

		if (options.networkPolicy === "none") {
			dockerArgs.push("--network", "none");
		}
		if (options.unixSocketPath) {
			dockerArgs.push("-v", `${resolve(options.unixSocketPath)}:/run/pi-swarm/board.sock`);
		}

		const containerEnv: Record<string, string> = {
			...options.workerEnv,
			PI_DEEPSEEK_BASE_URL: endpoint.baseUrl,
			PI_CODING_AGENT_SESSION_DIR: "/run/pi-session",
		};
		if (options.unixSocketPath) {
			containerEnv.PI_SWARM_SOCKET = "/run/pi-swarm/board.sock";
		}
		for (const [key, value] of Object.entries(containerEnv)) {
			dockerArgs.push("-e", `${key}=${value}`);
		}

		dockerArgs.push(image, "--mode", "rpc", ...options.rpcArgs);
		return {
			command: "docker",
			args: dockerArgs,
			env: scrubWorkerEnv(process.env),
			cwd: options.cwd,
			tier: "docker",
		};
	}

	const rpcEntry = getRpcEntryPath();
	const nodeCommand = isBunBinary ? rpcEntry : process.execPath;
	const baseArgs = isBunBinary ? ["--mode", "rpc", ...options.rpcArgs] : [rpcEntry, ...options.rpcArgs];

	if (options.tier === "seatbelt" && isSeatbeltAvailable()) {
		const writablePaths = [options.sessionDir, "/tmp", "/private/tmp"];
		if (!options.readOnly) {
			writablePaths.push(options.cwd);
		}
		const profile = generateSeatbeltProfile({
			cwd: options.cwd,
			readOnly: options.readOnly,
			writablePaths,
			unixSocketPath: options.unixSocketPath,
			networkPolicy: options.networkPolicy,
			inferenceHost: endpoint.host,
			inferencePort: endpoint.port,
		});
		const profilePath = options.seatbeltProfilePath ?? resolve(options.sessionDir, "worker.sb");
		return {
			command: "/usr/bin/sandbox-exec",
			args: ["-f", profilePath, nodeCommand, ...baseArgs],
			env,
			cwd: options.cwd,
			tier: "seatbelt",
			seatbeltProfile: profile,
		};
	}

	return {
		command: nodeCommand,
		args: baseArgs,
		env,
		cwd: options.cwd,
		tier: "process",
	};
}
