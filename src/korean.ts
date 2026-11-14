// Korean-language helpers: word boundaries that tolerate trailing particles
// (조사), and particle adjustment when the replacement changes the final
// consonant (받침) of a word.

// Characters that count as "part of a word" for whole-word matching.
// Written as an explicit class so the regex does not need the `u` flag
// (which would change how user-supplied regex patterns are parsed).
export const WORD_CHAR =
	"[0-9A-Za-z_\\u00C0-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF" +
	"\\u3040-\\u30FF\\u3131-\\u318E\\u4E00-\\u9FFF\\uAC00-\\uD7A3]";

// Particles, copula endings and noun suffixes that may follow a word without
// breaking whole-word matching ("홍길동은", "홍길동에게서도", "홍길동이었다").
// They can chain, so "에게" + "서" + "도" is accepted.
const BOUNDARY_SUFFIXES = [
	"은", "는", "이", "가", "을", "를", "의", "에", "에서", "에게", "에게서",
	"께", "께서", "한테", "한테서", "더러", "와", "과", "도", "만", "로",
	"으로", "서", "써", "부터", "까지", "조차", "마저", "보다", "처럼",
	"같이", "만큼", "랑", "이랑", "나", "이나", "나마", "이나마", "든지",
	"이든지", "든", "이든", "라도", "이라도", "야", "아", "여", "이여",
	"야말로", "이야말로", "요", "고", "이고", "라", "이라", "란", "이란",
	"며", "이며", "면", "이면", "니까", "이니까", "마다", "밖에", "뿐",
	"대로", "하고", "엔", "다", "이다", "였", "이었", "었", "예요",
	"이에요", "에요", "입니다", "습니다", "인", "이지", "지", "네", "이네",
	"들", "님", "씨",
];

const SUFFIX_ALT = [...BOUNDARY_SUFFIXES]
	.sort((a, b) => b.length - a.length)
	.join("|");

/** Wrap a regex source so it only matches whole words (Korean-aware). */
export function wholeWordPattern(pattern: string): string {
	return (
		`(?<!${WORD_CHAR})(?:${pattern})` +
		`(?=(?:${SUFFIX_ALT})*(?!${WORD_CHAR}))`
	);
}

// ── 받침 detection ──────────────────────────────────────────────

const HANGUL_START = 0xac00;
const HANGUL_END = 0xd7a3;
const JONG_RIEUL = 8;

// How a digit is read in Sino-Korean (일, 이, 삼 …): [has 받침, 받침 is ㄹ]
const DIGIT_BATCHIM: Record<string, [boolean, boolean]> = {
	"0": [true, false], // 영
	"1": [true, true], // 일
	"2": [false, false], // 이
	"3": [true, false], // 삼
	"4": [false, false], // 사
	"5": [false, false], // 오
	"6": [true, false], // 육
	"7": [true, true], // 칠
	"8": [true, true], // 팔
	"9": [false, false], // 구
};

type Ending = "consonant" | "rieul" | "vowel";

/** Classify the last character of a word, or null if unknown (e.g. Latin). */
export function finalEnding(word: string): Ending | null {
	if (!word) return null;
	const ch = word[word.length - 1];
	const code = ch.charCodeAt(0);
	if (code >= HANGUL_START && code <= HANGUL_END) {
		const jong = (code - HANGUL_START) % 28;
		if (jong === 0) return "vowel";
		return jong === JONG_RIEUL ? "rieul" : "consonant";
	}
	const digit = DIGIT_BATCHIM[ch];
	if (digit) {
		if (!digit[0]) return "vowel";
		return digit[1] ? "rieul" : "consonant";
	}
	return null;
}

// ── Particle adjustment ─────────────────────────────────────────

interface JosaPair {
	/** Form used after a final consonant ("홍길동은"). */
	c: string;
	/** Form used after a vowel ("철수는"). */
	v: string;
	/** ㄹ 받침 takes the vowel form (으로/로: "서울로"). */
	rieulAsVowel?: boolean;
	/** Consonant form only counts at the end of a word (주격 이 ≠ 이지). */
	cAtWordEnd?: boolean;
	/** Vowel form is not this particle when followed by one of these. */
	vNotBefore?: string;
	/** Disambiguates forms shared by two pairs (야). */
	vOnlyBefore?: string;
	vNeverBefore?: string;
	/** Finding the vowel form is a guess (it may not be this particle). */
	vGuess?: boolean;
	/** Finding the vowel form followed by more Hangul is a guess (철수다방). */
	vGuessBeforeHangul?: boolean;
}

const JOSA_PAIRS: JosaPair[] = [
	{ c: "은", v: "는" },
	{ c: "이", v: "가", cAtWordEnd: true },
	{ c: "을", v: "를" },
	{ c: "과", v: "와" },
	{ c: "으로", v: "로", rieulAsVowel: true },
	{ c: "이나", v: "나" },
	{ c: "이란", v: "란" },
	{ c: "이라", v: "라" },
	{ c: "이랑", v: "랑" },
	{ c: "이며", v: "며" },
	{ c: "이여", v: "여" },
	{ c: "이든", v: "든" },
	{ c: "이고", v: "고" },
	{ c: "이면", v: "면" },
	// 서술격 조사 '이다' and its conjugations. After a vowel the '이' is
	// dropped (철수다), so seeing the vowel form is less certain.
	{ c: "이다", v: "다", vNotBefore: "운워움웠웁", vGuessBeforeHangul: true },
	{ c: "이었", v: "였" },
	{ c: "이에요", v: "예요" },
	{ c: "이어서", v: "여서", vGuess: true },
	{ c: "이어야", v: "여야", vGuess: true },
	{ c: "이어도", v: "여도", vGuess: true },
	{ c: "이지", v: "지", vGuess: true },
	{ c: "이니", v: "니", vGuess: true },
	{ c: "이죠", v: "죠", vGuess: true },
	{ c: "이던", v: "던", vGuess: true },
	{ c: "이잖", v: "잖", vGuess: true },
	{ c: "이래", v: "래", vGuess: true },
	{ c: "이므로", v: "므로", vGuess: true },
	{ c: "이거든", v: "거든", vGuess: true },
	// "야" is either vocative (홍길동아 / 철수야) or copula (홍길동이야 / 철수야).
	// After a vowel we guess vocative when a comma or "!" follows.
	{ c: "아", v: "야", vOnlyBefore: ",!~", vGuess: true },
	{ c: "이야", v: "야", vNeverBefore: ",!~", vGuess: true },
];

function takesConsonantForm(ending: Ending, pair: JosaPair): boolean {
	if (ending === "vowel") return false;
	if (ending === "rieul" && pair.rieulAsVowel) return false;
	return true;
}

function isHangulSyllable(ch: string): boolean {
	if (!ch) return false;
	const code = ch.charCodeAt(0);
	return code >= HANGUL_START && code <= HANGUL_END;
}

export interface JosaChange {
	/** Particle text found after the original word. */
	from: string;
	/** What it becomes ("" when the copula '이' is dropped). */
	to: string;
	/** The rule could be wrong here; ask the user to check. */
	guess: boolean;
}

/**
 * Find a particle at `after` (the text right after the original word) and
 * return how it should be rewritten for `replacement`, or null to leave it.
 */
export function adjustJosa(
	original: string,
	replacement: string,
	after: string
): JosaChange | null {
	const newEnding = finalEnding(replacement);
	if (!newEnding) return null;
	const oldEnding = finalEnding(original);

	let best: { pair: JosaPair; form: string; guess: boolean } | null = null;
	for (const pair of JOSA_PAIRS) {
		// Only look for the form that fits the original word, which avoids
		// treating "철수이…" as a particle. Unknown endings (Latin) allow both.
		const candidates = oldEnding
			? [takesConsonantForm(oldEnding, pair) ? pair.c : pair.v]
			: [pair.c, pair.v];
		for (const form of candidates) {
			if (!after.startsWith(form)) continue;
			const next = after.charAt(form.length);
			let guess = oldEnding === null;
			if (form === pair.c) {
				if (pair.cAtWordEnd && isHangulSyllable(next)) continue;
			} else {
				if (pair.vNotBefore && next && pair.vNotBefore.includes(next))
					continue;
				if (pair.vOnlyBefore && !(next && pair.vOnlyBefore.includes(next)))
					continue;
				if (pair.vNeverBefore && next && pair.vNeverBefore.includes(next))
					continue;
				if (pair.vGuess) guess = true;
				if (pair.vGuessBeforeHangul && isHangulSyllable(next))
					guess = true;
			}
			if (!best || form.length > best.form.length)
				best = { pair, form, guess };
		}
	}

	if (!best) {
		// Copula '이' followed by an ending not listed above
		// (홍길동이잖아요 → 철수잖아요). Only drop it; never insert it, since
		// text after a vowel-final word may be a suffix (철수네 집).
		if (
			oldEnding !== "vowel" &&
			newEnding === "vowel" &&
			after.startsWith("이") &&
			isHangulSyllable(after.charAt(1))
		) {
			return { from: "이", to: "", guess: true };
		}
		return null;
	}

	const target = takesConsonantForm(newEnding, best.pair)
		? best.pair.c
		: best.pair.v;
	if (target === best.form) return null;
	return { from: best.form, to: target, guess: best.guess };
}
