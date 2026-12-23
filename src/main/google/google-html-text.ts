import { decodeHtmlEntities } from '../../shared/text/html-entities'
import { htmlTagAttributes } from '../network/page-metadata/html-head-tags'

// Attribute text up to the tag's closing bracket. A quote opens a value only right after `=`, and
// only when its closing quote follows, so `it's` in an unquoted value is plain text and a quoted
// value may hold `>` or a `<` that cannot start markup. There is exactly one way to read any
// attribute text, and no tag spans a `<` where a match could start, so a failed match never
// rescans past the next possible tag and the whole pass stays linear.
const NOT_MARKUP_START = '<(?![a-z/!?])'
const QUOTED_VALUE = `\\s*(?:"(?:[^"<]|${NOT_MARKUP_START})*"|'(?:[^'<]|${NOT_MARKUP_START})*')`
const ATTRIBUTES = `(?:[^<>=]|=(?:${QUOTED_VALUE}|(?!${QUOTED_VALUE})))*`

// One markup token per match, leftmost first, so a tag inside a comment or quoted value is never
// read as a tag of its own: a comment, a start or end tag (exact name), or a declaration such as a
// doctype. A `<` not followed by a name stays text.
const MARKUP = new RegExp(
  [
    '<!--[\\s\\S]*?(?:-->|$)',
    `<(\\/?)([a-z][^\\s/<>]*)(?=[\\s/>])${ATTRIBUTES}>`,
    '<[!?][^<>]*>'
  ].join('|'),
  'gi'
)

// Elements whose contents are never shown as message text.
const HIDDEN = new Set(['script', 'style', 'head'])

const BLOCK_END = /^(?:p|div|li|tr|h[1-6]|blockquote)$/

function tagToText(tagName: string, isEndTag: boolean): string {
  if (tagName === 'br') {
    return '\n'
  }
  if (tagName === 'td' || tagName === 'th') {
    // NUL marks a cell edge until entities are decoded, so htmlToText can space cells apart only
    // between visible text. Mail text has no use for NUL, so a NUL in the message reads the same way.
    return '\0'
  }
  if (isEndTag) {
    return BLOCK_END.test(tagName) ? '\n' : ''
  }
  return tagName === 'li' ? '- ' : ''
}

// A plain space, not U+00A0, so the line-end trim in htmlToText strips it.
const decodeText = (text: string): string => decodeHtmlEntities(text.replace(/&nbsp;/gi, ' '))

// Where an `<a>` tag leads outside the message, written as a browser would request it.
function linkAddress(tag: string): string | undefined {
  const [attributes] = htmlTagAttributes(tag, 'a')
  const href = decodeHtmlEntities(attributes?.get('href') ?? '').trim()
  return /^(?:https?:\/\/|mailto:)\S/i.test(href)
    ? href.replace(/[\t\n\r]/g, '').replaceAll(' ', '%20')
    : undefined
}

const bareAddress = (address: string): string =>
  address.replace(/^(?:https?:\/\/|mailto:)|\/$/gi, '')

// `label (address)`; a label that shows no words, such as a logo, or is the address stays alone.
function linkText(label: string, address: string): string {
  const text = decodeText(label)
  const words = text.replace(/(?<![\s\0])[\s\0]+$/, '')
  if (!words || bareAddress(words.replaceAll('\0', '').trim()) === bareAddress(address)) {
    return label
  }
  // Escaped again, because htmlToText decodes the whole message.
  return `${words} (${address})${text.slice(words.length)}`.replaceAll('&', '&amp;')
}

function markupToText(html: string): string {
  const markup = new RegExp(MARKUP)
  // While a link is open, `text` holds only its label.
  let link: { address: string; before: string } | undefined
  const endLink = (): void => {
    if (link) {
      text = link.before + linkText(text, link.address)
      link = undefined
    }
  }
  // A hidden element with no end tag left keeps its text, and later ones skip the search.
  const unclosed = new Set<string>()
  let text = ''
  let last = 0
  for (let match = markup.exec(html); match; match = markup.exec(html)) {
    text += html.slice(last, match.index)
    last = markup.lastIndex
    const [, slash, name] = match
    if (!name) {
      continue
    }
    const tagName = name.toLowerCase()
    if (tagName === 'a') {
      endLink()
      const address = slash ? undefined : linkAddress(match[0])
      if (address) {
        link = { address, before: text }
        text = ''
      }
    }
    if (!slash && HIDDEN.has(tagName) && !unclosed.has(tagName)) {
      const endTag = new RegExp(`<\\/${tagName}\\s*>`, 'gi')
      endTag.lastIndex = last
      if (endTag.test(html)) {
        last = markup.lastIndex = endTag.lastIndex
      } else {
        unclosed.add(tagName)
      }
      continue
    }
    text += tagToText(tagName, Boolean(slash))
  }
  text += html.slice(last)
  endLink()
  return text
}

// An HTML email or file as plain text: block ends become line breaks, tags go, entities are decoded.
export function htmlToText(html: string): string {
  return (
    decodeText(markupToText(html))
      // One space between cells' visible text; empty spacer cells and cells that end a line add none.
      .replace(/(?<=[^\s\0])\0+(?=[^\s\0])/g, ' ')
      .replaceAll('\0', '')
      // Only from the first space or tab of a run, so a long run that ends in text stays linear.
      .replace(/(?<![ \t])[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}
