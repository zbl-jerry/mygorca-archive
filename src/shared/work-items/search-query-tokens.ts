export type SearchQueryToken = {
  value: string
  raw: string
}

export type TaskSearchQueryToken = SearchQueryToken & { grouped?: true }

// Why: an apostrophe inside a word (won't-fix, don't) is text, not an opening quote.
function opensApostropheQuote(text: string, index: number): boolean {
  return text[index] === "'" && !/[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, index - 2), index))
}

export function hasQuoteOpeningApostrophe(value: string): boolean {
  return [...value.matchAll(/'/g)].some((match) => opensApostropheQuote(value, match.index))
}

function readQuotedSegment(
  query: string,
  start: number,
  quote: string,
  unclosedQuotes: Set<string>
): SearchQueryToken {
  if (!unclosedQuotes.has(quote)) {
    let value = ''
    for (let i = start + 1; i < query.length; i += 1) {
      const char = query[i]
      if (char === quote) {
        return { value, raw: query.slice(start, i + 1) }
      }
      const next = query[i + 1]
      value += char === '\\' && (next === quote || next === '\\') ? query[++i] : char
    }
    // Why: later openers of this quote sit inside escaped pairs, so rescanning them would fail too (O(n^2)).
    unclosedQuotes.add(quote)
  }
  // Why: legacy queries left backslashes literal, even immediately before a closing quote.
  const end = query.indexOf(quote, start + 1)
  const raw = query.slice(start, end === -1 ? undefined : end + 1)
  return { value: raw.slice(1, end === -1 ? undefined : -1), raw }
}

export function tokenizeSearchQueryWithRaw(rawQuery: string): SearchQueryToken[] {
  return scanSearchQuery(rawQuery, false)
}

export function tokenizeTaskSearchQuery(rawQuery: string): TaskSearchQueryToken[] {
  return scanSearchQuery(rawQuery, true)
}

function scanSearchQuery(rawQuery: string, preserveGroups: boolean): TaskSearchQueryToken[] {
  const tokens: TaskSearchQueryToken[] = []
  let value = ''
  let raw = ''
  let grouped = false
  let depth = 0
  const unclosedQuotes = new Set<string>()
  for (let i = 0; i <= rawQuery.length; i += 1) {
    const char = rawQuery[i]
    if (char === undefined || (/\s/.test(char) && (!grouped || depth === 0))) {
      if (raw) {
        tokens.push(grouped ? { value, raw, grouped: true } : { value, raw })
        value = ''
        raw = ''
        grouped = false
      }
    } else if (char === '"' || opensApostropheQuote(rawQuery, i)) {
      const segment = readQuotedSegment(rawQuery, i, char, unclosedQuotes)
      value += segment.value
      raw += segment.raw
      i += segment.raw.length - 1
    } else {
      if (preserveGroups && char === '(') {
        grouped ||= depth === 0 && !raw
        depth += 1
      } else if (preserveGroups && char === ')') {
        depth -= 1
        if (depth < 0) {
          return scanSearchQuery(rawQuery, false)
        }
      }
      value += char
      raw += char
    }
  }
  return depth === 0 ? tokens : scanSearchQuery(rawQuery, false)
}
