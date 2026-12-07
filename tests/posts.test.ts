import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatDate, isValidSlug, slugify, statusLabel, statusOf, timeAgo } from '../src/lib/posts.ts'
import type { DraftFields, PublishedSnapshot } from '../src/lib/types.ts'

const body = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

const draft = (over: Partial<DraftFields> = {}): DraftFields => ({
  title: 'Runner’s knee',
  slug: 'runners-knee',
  excerpt: 'What it is and how to ease it.',
  published_on: '2026-10-28',
  body: body('Rest it.'),
  ...over,
})

/** What publish_post() freezes from a draft. */
const snapshotOf = (d: DraftFields): PublishedSnapshot => ({
  slug: d.slug,
  title: d.title,
  excerpt: d.excerpt,
  publishedAt: d.published_on,
  body: d.body,
})

describe('slugify', () => {
  it('turns a title into a web address', () => {
    expect(slugify("Runner's knee: what it is")).toBe('runners-knee-what-it-is')
  })

  it('drops curly apostrophes too, as typed on a phone', () => {
    expect(slugify('Runner’s knee')).toBe('runners-knee')
  })

  it('strips accents rather than the whole letter', () => {
    expect(slugify('Café crème brûlée')).toBe('cafe-creme-brulee')
  })

  it('collapses runs of punctuation and spaces into one hyphen', () => {
    expect(slugify('  Back pain -- & what   to do?! ')).toBe('back-pain-what-to-do')
  })

  it('keeps numbers', () => {
    expect(slugify('5 stretches for 2026')).toBe('5-stretches-for-2026')
  })

  it('is empty when the title has nothing usable', () => {
    expect(slugify('?!… —')).toBe('')
  })

  it('stops at 80 characters without leaving a trailing hyphen', () => {
    // 79 letters, then a space that lands exactly on the 80th character.
    const slug = slugify(`${'a'.repeat(79)} tail`)
    expect(slug).toBe('a'.repeat(79))
  })

  it('always produces an address the database will accept', () => {
    const titles = ["Runner's knee: what it is", 'Café crème', '  --Hello--  ', 'ÀÉÎÕÜ ñ ç', `${'word '.repeat(30)}`]
    for (const title of titles) expect(isValidSlug(slugify(title)), title).toBe(true)
  })
})

describe('isValidSlug', () => {
  it.each(['runners-knee', 'a', '2026', 'post-2'])('accepts %s', (slug) => {
    expect(isValidSlug(slug)).toBe(true)
  })

  it.each([
    ['empty', ''],
    ['capitals', 'Runners-Knee'],
    ['spaces', 'runners knee'],
    ['a leading hyphen', '-runners-knee'],
    ['a trailing hyphen', 'runners-knee-'],
    ['a double hyphen', 'runners--knee'],
    ['a slash', 'blog/runners-knee'],
    ['an underscore', 'runners_knee'],
    ['an accent', 'café'],
  ])('rejects %s', (_why, slug) => {
    expect(isValidSlug(slug)).toBe(false)
  })
})

describe('statusOf', () => {
  it('is a draft until something has been published', () => {
    expect(statusOf({ ...draft(), published: null })).toBe('draft')
  })

  it('is published when the draft matches what is live', () => {
    const d = draft()
    expect(statusOf({ ...d, published: snapshotOf(d) })).toBe('published')
  })

  it.each([
    ['title', { title: 'Runner’s knee, explained' }],
    ['web address', { slug: 'runners-knee-explained' }],
    ['summary', { excerpt: 'A new summary.' }],
    ['date', { published_on: '2026-11-01' }],
    ['article', { body: body('Rest it, then strengthen it.') }],
  ] as [string, Partial<DraftFields>][])('has unpublished changes once the %s is edited', (_field, edit) => {
    const live = snapshotOf(draft())
    expect(statusOf({ ...draft(edit), published: live })).toBe('changed')
  })

  it('ignores the order Postgres returns the article’s keys in', () => {
    const d = draft({
      body: { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Hi' }] }] },
    })
    const reordered = { content: [{ content: [{ text: 'Hi', type: 'text' }], attrs: { level: 2 }, type: 'heading' }], type: 'doc' }
    expect(statusOf({ ...d, published: { ...snapshotOf(d), body: reordered } })).toBe('published')
  })

  it('treats a missing attribute and an undefined one as the same', () => {
    const d = draft({ body: { type: 'doc', content: [{ type: 'paragraph', attrs: undefined }] } })
    const live = { ...snapshotOf(d), body: { type: 'doc', content: [{ type: 'paragraph' }] } }
    expect(statusOf({ ...d, published: live })).toBe('published')
  })

  it('still notices when the article’s blocks are reordered', () => {
    const a = { type: 'paragraph', content: [{ type: 'text', text: 'First' }] }
    const b = { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] }
    const d = draft({ body: { type: 'doc', content: [a, b] } })
    const live = { ...snapshotOf(d), body: { type: 'doc', content: [b, a] } }
    expect(statusOf({ ...d, published: live })).toBe('changed')
  })

  it('has a label for every status', () => {
    expect(statusLabel).toEqual({ draft: 'Draft', published: 'Published', changed: 'Unpublished changes' })
  })
})

describe('timeAgo', () => {
  const now = new Date('2026-10-28T12:00:00Z')
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    [0, 'just now'],
    [44, 'just now'],
    [50, '50 seconds ago'],
    [5 * 60, '5 minutes ago'],
    [3 * 3600, '3 hours ago'],
    [24 * 3600, 'yesterday'],
    [3 * 86400, '3 days ago'],
    [14 * 86400, '2 weeks ago'],
    [90 * 86400, '3 months ago'],
    [800 * 86400, '2 years ago'],
  ])('%i seconds ago reads "%s"', (seconds, text) => {
    expect(timeAgo(ago(seconds))).toBe(text)
  })
})

describe('formatDate', () => {
  it('writes a post’s date the British way', () => {
    expect(formatDate('2026-10-28')).toBe('28 Oct 2026')
  })

  it('doesn’t slip a day at the turn of the year', () => {
    expect(formatDate('2026-01-01')).toBe('1 Jan 2026')
    expect(formatDate('2026-12-31')).toBe('31 Dec 2026')
  })
})
