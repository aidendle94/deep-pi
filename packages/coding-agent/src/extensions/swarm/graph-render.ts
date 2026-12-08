/**
 * Render Mermaid coordination graphs to Unicode ANSI box-drawing art using Pi's bundled
 * `lovely-mermaid` renderer, with graceful fallback when terminal width is tight.
 */

import { type AnsiTheme, render, toAnsi } from "lovely-mermaid";
import type { Theme, ThemeColor } from "../../modes/interactive/theme/theme.ts";

export interface RenderedMermaidGraph {
	rendered: boolean;
	lines: string[];
	width: number;
	warning?: string;
}

/** Render a Mermaid diagram into themed ANSI lines (or plain Unicode lines when `theme` is omitted). */
export function renderMermaidTerminal(
	source: string,
	options: { maxWidth?: number; theme?: Pick<Theme, "fg" | "getFgAnsi"> } = {},
): RenderedMermaidGraph {
	let art = render(source);
	if (!art) {
		return {
			rendered: false,
			lines: source.split("\n"),
			width: 0,
			warning: "Mermaid diagram could not be parsed",
		};
	}

	if (art.warnings.length > 0) {
		return {
			rendered: false,
			lines: source.split("\n"),
			width: art.width,
			warning: art.warnings[0],
		};
	}

	// If a horizontal `flowchart LR` is wider than the terminal viewport, automatically re-lay out as `flowchart TD`.
	if (options.maxWidth && art.width > options.maxWidth && /^flowchart\s+LR\b/m.test(source)) {
		const verticalArt = render(source.replace(/^flowchart\s+LR\b/m, "flowchart TD"));
		if (verticalArt && verticalArt.warnings.length === 0 && verticalArt.width <= art.width) {
			art = verticalArt;
		}
	}

	if (options.maxWidth && art.width > options.maxWidth) {
		return {
			rendered: false,
			lines: art.plain,
			width: art.width,
			warning: `Diagram is ${art.width} columns wide (viewport ${options.maxWidth}); showing unclipped/scroll view`,
		};
	}

	if (options.theme) {
		const theme = options.theme;
		const foreground = (color: ThemeColor) => theme.getFgAnsi(color).slice(2, -1);
		const ansiTheme: AnsiTheme = {
			border: foreground("borderMuted"),
			text: foreground("text"),
			edge: foreground("accent"),
			edgeLabel: foreground("text"),
			title: `1;${foreground("accent")}`,
		};
		return {
			rendered: true,
			lines: toAnsi(art, ansiTheme),
			width: art.width,
		};
	}

	return {
		rendered: true,
		lines: art.plain,
		width: art.width,
	};
}
