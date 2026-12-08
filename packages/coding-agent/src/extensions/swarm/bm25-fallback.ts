/**
 * Pure-TypeScript Okapi BM25 fallback used only if a Node runtime lacks SQLite FTS5.
 */

export interface Bm25Document {
	id: string;
	text: string;
}

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((token) => token.length >= 2);
}

/** Rank documents by Okapi BM25 relevance against `query`, returning normalized positive scores. */
export function rankDocumentsBm25(
	documents: readonly Bm25Document[],
	query: string,
	limit: number,
): Array<{ id: string; score: number }> {
	const queryTerms = Array.from(new Set(tokenize(query)));
	if (queryTerms.length === 0 || documents.length === 0) return [];

	const k1 = 1.5;
	const b = 0.75;
	const tokenized = documents.map((doc) => ({ id: doc.id, tokens: tokenize(doc.text) }));
	const avgLen = tokenized.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(1, tokenized.length);
	const totalDocs = tokenized.length;

	const docFreq = new Map<string, number>();
	for (const term of queryTerms) {
		let count = 0;
		for (const doc of tokenized) {
			if (doc.tokens.includes(term)) count += 1;
		}
		docFreq.set(term, count);
	}

	const scored: Array<{ id: string; score: number }> = [];
	for (const doc of tokenized) {
		if (doc.tokens.length === 0) continue;
		const tf = new Map<string, number>();
		for (const token of doc.tokens) {
			tf.set(token, (tf.get(token) ?? 0) + 1);
		}

		let score = 0;
		for (const term of queryTerms) {
			const freq = tf.get(term) ?? 0;
			if (freq === 0) continue;
			const df = docFreq.get(term) ?? 0;
			const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
			const denom = freq + k1 * (1 - b + b * (doc.tokens.length / Math.max(1, avgLen)));
			score += idf * ((freq * (k1 + 1)) / denom);
		}
		if (score > 0) {
			scored.push({ id: doc.id, score });
		}
	}

	scored.sort((a, bDoc) => bDoc.score - a.score);
	return scored.slice(0, Math.max(1, limit));
}
