// @vitest-environment jsdom
/**
 * The editor screen: autosave, the web address field, and what Publish,
 * Unpublish and Delete send to Supabase. The real component runs against the
 * real Supabase client with its two entry points (`from`, `rpc`) intercepted,
 * so no request leaves the test. Only the Tiptap surface is swapped for a
 * plain textarea, since jsdom has no layout for it to measure.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JSONContent } from '@tiptap/react'
import type { Post } from '../src/lib/types.ts'

vi.hoisted(() => {
  process.env.VITE_SUPABASE_URL = 'https://db.example.supabase.co'
  process.env.VITE_SUPABASE_ANON_KEY = 'anon-key'
})

vi.mock('../src/components/RichText.tsx', () => ({
  default: ({ onChange }: { onChange: (value: JSONContent) => void }) => (
    <textarea aria-label="Article" onChange={(e) => onChange(article(e.target.value))} />
  ),
}))

import PostEditor from '../src/components/PostEditor.tsx'
import { supabase } from '../src/lib/supabase.ts'

const article = (text: string): JSONContent => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

const DRAFT: Post = {
  id: 'post-1',
  site_id: 'site-1',
  title: '',
  slug: '',
  excerpt: '',
  published_on: '2026-10-28',
  body: { type: 'doc', content: [{ type: 'paragraph' }] },
  published: null,
  published_at: null,
  updated_at: '2026-10-28T09:00:00Z',
}

const WRITTEN: Post = {
  ...DRAFT,
  title: 'Runner’s knee',
  slug: 'runners-knee',
  excerpt: 'What it is and how to ease it.',
  body: article('Rest it.'),
}

const LIVE: Post = {
  ...WRITTEN,
  published: {
    slug: 'runners-knee',
    title: 'Runner’s knee',
    excerpt: 'What it is and how to ease it.',
    publishedAt: '2026-10-28',
    body: article('Rest it.'),
  },
  published_at: '2026-10-28T10:00:00Z',
}

type DbError = { code?: string; message: string }

/** Everything the editor asked Supabase to do, in order. */
let sent: { op: string; payload?: unknown }[]
/** Set to make the next requests of that kind fail. */
let failing: { save?: DbError; publish?: DbError; unpublish?: DbError; delete?: DbError }
/** The row as the fake database holds it. */
let row: Post
let onChange: ReturnType<typeof vi.fn<(post: Post) => void>>
let onDelete: ReturnType<typeof vi.fn<() => void>>
let confirm: ReturnType<typeof vi.fn<(message?: string) => boolean>>

function open(post: Post, siteUrl: string | null = 'https://orpington-osteopaths.test/') {
  row = post
  return render(<PostEditor post={post} siteUrl={siteUrl} onChange={onChange} onDelete={onDelete} />)
}

const field = {
  title: () => screen.getByLabelText('Title') as HTMLInputElement,
  slug: () => screen.getByLabelText('Web address') as HTMLInputElement,
  summary: () => screen.getByLabelText(/^Summary/) as HTMLTextAreaElement,
  date: () => screen.getByLabelText(/^Date/) as HTMLInputElement,
  article: () => screen.getByLabelText('Article') as HTMLTextAreaElement,
}
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })
const saves = () => sent.filter((s) => s.op === 'save')
const ops = () => sent.map((s) => s.op)

/** Let `ms` pass and any request that fires finish. */
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const click = async (el: HTMLElement) => {
  fireEvent.click(el)
  await wait(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-28T12:00:00Z'))
  sent = []
  failing = {}
  onChange = vi.fn()
  onDelete = vi.fn()
  confirm = vi.fn(() => true)
  vi.stubGlobal('confirm', confirm)

  vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
    if (table !== 'posts') throw new Error(`unexpected table ${table}`)
    return {
      update: (payload: Partial<Post>) => ({
        eq: () => ({
          select: () => ({
            single: async () => {
              sent.push({ op: 'save', payload })
              if (failing.save) return { data: null, error: failing.save }
              row = { ...row, ...payload }
              return { data: row, error: null }
            },
          }),
        }),
      }),
      delete: () => ({
        eq: async () => {
          sent.push({ op: 'delete' })
          return { error: failing.delete ?? null }
        },
      }),
    }
  }) as never)

  vi.spyOn(supabase, 'rpc').mockImplementation((async (fn: string, args: { post_id: string }) => {
    sent.push({ op: fn, payload: args })
    if (fn === 'publish_post') {
      if (failing.publish) return { data: null, error: failing.publish }
      row = {
        ...row,
        published: { slug: row.slug, title: row.title, excerpt: row.excerpt, publishedAt: row.published_on, body: row.body },
        published_at: '2026-10-28T12:00:00Z',
      }
      return { data: row, error: null }
    }
    if (fn === 'unpublish_post') {
      if (failing.unpublish) return { data: null, error: failing.unpublish }
      row = { ...row, published: null, published_at: null }
      return { data: row, error: null }
    }
    throw new Error(`unexpected rpc ${fn}`)
  }) as never)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('autosave', () => {
  it('saves the draft shortly after typing stops', async () => {
    open(DRAFT)
    type(field.title(), 'Runner’s knee')
    expect(screen.getByText('Saving…')).toBeTruthy()

    await wait(699)
    expect(saves()).toHaveLength(0)

    await wait(1)
    expect(saves()).toEqual([
      { op: 'save', payload: { title: 'Runner’s knee', slug: '', excerpt: '', published_on: '2026-10-28', body: DRAFT.body } },
    ])
    expect(screen.getByText('Saved as draft')).toBeTruthy()
  })

  it('waits for a pause instead of saving every keystroke', async () => {
    open(DRAFT)
    type(field.title(), 'R')
    await wait(400)
    type(field.title(), 'Ru')
    await wait(400)
    type(field.title(), 'Run')
    await wait(700)
    expect(saves()).toHaveLength(1)
    expect(saves()[0].payload).toMatchObject({ title: 'Run' })
  })

  it('saves every field the client can edit', async () => {
    open(DRAFT)
    type(field.title(), 'Runner’s knee')
    type(field.slug(), 'runners-knee')
    type(field.summary(), 'What it is.')
    type(field.date(), '2026-11-05')
    type(field.article(), 'Rest it.')
    await wait(700)
    expect(saves().at(-1)!.payload).toEqual({
      title: 'Runner’s knee',
      slug: 'runners-knee',
      excerpt: 'What it is.',
      published_on: '2026-11-05',
      body: article('Rest it.'),
    })
  })

  it('never sends the live snapshot, which only Publish may change', async () => {
    open(LIVE)
    type(field.title(), 'Edited')
    await wait(700)
    expect(Object.keys(saves()[0].payload as object).sort()).toEqual(['body', 'excerpt', 'published_on', 'slug', 'title'])
  })

  it('hands the saved post back to the list', async () => {
    open(DRAFT)
    type(field.title(), 'Runner’s knee')
    await wait(700)
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'post-1', title: 'Runner’s knee' }))
  })

  it('says so when a save fails, and tries again on the next edit', async () => {
    failing.save = { message: 'Network request failed' }
    open(DRAFT)
    type(field.title(), 'Runner’s knee')
    await wait(700)
    expect(screen.getByRole('alert').textContent).toBe('Network request failed')
    expect(screen.getByText('Not saved')).toBeTruthy()

    failing = {}
    type(field.title(), 'Runner’s knee!')
    await wait(700)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Saved as draft')).toBeTruthy()
  })

  it('explains a web address another post already uses', async () => {
    failing.save = { code: '23505', message: 'duplicate key value violates unique constraint "posts_site_slug_key"' }
    open(WRITTEN)
    type(field.slug(), 'back-pain')
    await wait(700)
    expect(screen.getByRole('alert').textContent).toBe('Another post already uses this web address. Change it to save.')
  })

  it('saves unsaved typing when the post is closed', async () => {
    const view = open(DRAFT)
    type(field.title(), 'Runner’s knee')
    view.unmount()
    await wait(0)
    expect(saves()).toHaveLength(1)
    expect(saves()[0].payload).toMatchObject({ title: 'Runner’s knee' })
  })

  it('doesn’t save on close when nothing changed', async () => {
    const view = open(WRITTEN)
    view.unmount()
    await wait(0)
    expect(sent).toEqual([])
  })
})

describe('the web address', () => {
  it('is filled in from the title when the title field is left', async () => {
    open(DRAFT)
    type(field.title(), 'Runner’s knee: what it is')
    fireEvent.blur(field.title())
    expect(field.slug().value).toBe('runners-knee-what-it-is')
  })

  it('is left alone once the client has set one', async () => {
    open(WRITTEN)
    type(field.title(), 'A completely new title')
    fireEvent.blur(field.title())
    expect(field.slug().value).toBe('runners-knee')
  })

  it('is rewritten from the title on Generate', async () => {
    open(WRITTEN)
    type(field.title(), 'Back pain basics')
    fireEvent.click(button('Generate'))
    expect(field.slug().value).toBe('back-pain-basics')
  })

  it('turns capitals and spaces into a usable address as they are typed', async () => {
    open(DRAFT)
    type(field.slug(), 'Back Pain  Basics')
    expect(field.slug().value).toBe('back-pain-basics')
  })

  it('flags characters a web address can’t hold', async () => {
    open(DRAFT)
    type(field.slug(), 'back_pain!')
    expect(screen.getByText('Use lowercase letters, numbers and single hyphens only.')).toBeTruthy()
  })

  it('warns that changing it on a live post breaks saved links', async () => {
    open(LIVE)
    expect(screen.getByText('Changing this after publishing breaks links people have saved.')).toBeTruthy()
  })
})

describe('Publish', () => {
  it('saves what was just typed, then publishes', async () => {
    open(WRITTEN)
    type(field.title(), 'Runner’s knee, explained')
    await click(button('Publish'))
    expect(ops()).toEqual(['save', 'publish_post'])
    expect(sent[0].payload).toMatchObject({ title: 'Runner’s knee, explained' })
    expect(sent[1].payload).toEqual({ post_id: 'post-1' })
  })

  it('confirms it and settles into Published', async () => {
    open(WRITTEN)
    await click(button('Publish'))
    expect(screen.getByRole('status').textContent).toBe('Published. The website updates in about a minute.')
    expect(button('Published').disabled).toBe(true)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ published: expect.objectContaining({ slug: 'runners-knee' }) }))
  })

  it('doesn’t publish when the save before it fails', async () => {
    failing.save = { message: 'Network request failed' }
    open(WRITTEN)
    type(field.title(), 'Runner’s knee, explained')
    await click(button('Publish'))
    expect(ops()).toEqual(['save'])
    expect(screen.getByRole('alert').textContent).toBe('Network request failed')
    expect(button('Publish').disabled).toBe(false)
  })

  it('shows the database’s reason when a post isn’t ready', async () => {
    failing.publish = { message: 'Add a summary before publishing.' }
    open({ ...WRITTEN, excerpt: '' })
    await click(button('Publish'))
    expect(screen.getByRole('alert').textContent).toBe('Add a summary before publishing.')
    expect(screen.getByText('Draft')).toBeTruthy()
  })

  it('is offered again as soon as a live post is edited', async () => {
    open(LIVE)
    expect(button('Published').disabled).toBe(true)
    type(field.summary(), 'A better summary.')
    expect(screen.getByText('Unpublished changes')).toBeTruthy()
    expect(button('Publish').disabled).toBe(false)
  })
})

describe('Unpublish', () => {
  it('isn’t offered for a draft', () => {
    open(WRITTEN)
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
  })

  it('does nothing if the client backs out', async () => {
    confirm.mockReturnValue(false)
    open(LIVE)
    await click(button('Unpublish'))
    expect(confirm).toHaveBeenCalledWith('Take this post off the website? It stays here as a draft.')
    expect(sent).toEqual([])
  })

  it('takes the post off the website and back to a draft', async () => {
    open(LIVE)
    await click(button('Unpublish'))
    expect(ops()).toEqual(['unpublish_post'])
    expect(screen.getByRole('status').textContent).toBe('Taken off the website. It disappears in about a minute.')
    expect(screen.getByText('Draft')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
  })
})

describe('Delete', () => {
  it('does nothing if the client backs out', async () => {
    confirm.mockReturnValue(false)
    open(WRITTEN)
    await click(button('Delete'))
    expect(sent).toEqual([])
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('warns that a live post also leaves the website', async () => {
    open(LIVE)
    await click(button('Delete'))
    expect(confirm).toHaveBeenCalledWith('Delete this post? It will also be removed from the website. This can’t be undone.')
  })

  it('deletes a draft and closes it', async () => {
    open(WRITTEN)
    await click(button('Delete'))
    expect(confirm).toHaveBeenCalledWith('Delete this draft? This can’t be undone.')
    expect(ops()).toEqual(['delete'])
    expect(onDelete).toHaveBeenCalledOnce()
  })

  it('doesn’t save typing into a post that was just deleted', async () => {
    const view = open(WRITTEN)
    type(field.title(), 'Never mind')
    await click(button('Delete'))
    view.unmount()
    await wait(1000)
    expect(ops()).toEqual(['delete'])
  })

  it('keeps the post open when the delete fails', async () => {
    failing.delete = { message: 'Network request failed' }
    open(WRITTEN)
    await click(button('Delete'))
    expect(screen.getByRole('alert').textContent).toBe('Network request failed')
    expect(onDelete).not.toHaveBeenCalled()
  })
})

describe('the link to the live post', () => {
  const link = () => screen.queryByRole('link', { name: /View on website/ }) as HTMLAnchorElement | null

  it('points at the published address on the client’s site', () => {
    open(LIVE, 'https://orpington-osteopaths.test/')
    expect(link()?.href).toBe('https://orpington-osteopaths.test/blog/runners-knee')
  })

  it('keeps pointing at the live address while a new one is only in draft', () => {
    open(LIVE)
    type(field.slug(), 'knee-pain')
    expect(link()?.href).toBe('https://orpington-osteopaths.test/blog/runners-knee')
  })

  it('isn’t shown for a draft, or when the site has no address', () => {
    const view = open(WRITTEN)
    expect(link()).toBeNull()
    view.unmount()
    open(LIVE, null)
    expect(link()).toBeNull()
  })
})

describe('the summary', () => {
  it('counts characters against the 200 shown in search results', () => {
    open(DRAFT)
    type(field.summary(), 'x'.repeat(201))
    const hint = screen.getByText(/201\/200/)
    expect(hint.className).toContain('field__hint--error')
  })
})
