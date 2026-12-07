/**
 * The blog's rules live in Postgres, so these tests run the real migrations
 * in an in-process Postgres (PGlite) and act as each kind of person the way
 * Supabase does: by switching role and setting the JWT's user id.
 *
 * Only Supabase's own furniture is stubbed (see SUPABASE_STUB): the two API
 * roles, auth.users / auth.uid(), and pg_net's http_post, which here records
 * the call instead of sending it so we can see when a site would rebuild.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { statusOf } from '../src/lib/posts.ts'
import type { Post, PublishedSnapshot } from '../src/lib/types.ts'

const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url)
const PG_NET = 'create extension if not exists pg_net with schema extensions;'

const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;

  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text not null);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;

  create schema extensions;
  create schema net;
  create table net.calls (id bigserial primary key, url text not null, body jsonb);
  create function net.http_post(url text, body jsonb) returns bigint language sql
    as $$ insert into net.calls (url, body) values (url, body) returning id $$;
`

const ORPINGTON_HOOK = 'https://api.vercel.com/v1/integrations/deploy/orpington'
const KNIGHT_HOOK = 'https://api.vercel.com/v1/integrations/deploy/knight'

const article = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

let db: PGlite
let admin: string
let oliver: string // member of Orpington Osteopaths
let kate: string // member of Knight Osteopathy
let stranger: string // has an account, belongs to no site
let orpington: string
let knight: string

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
  return (await db.query<T>(sql, params)).rows
}

/** Run `fn` as a signed-in user, or as the public anon key when `user` is null. */
async function as<T>(user: string | null, fn: () => Promise<T>) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user ?? ''])
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`)
  try {
    return await fn()
  } finally {
    await db.exec('reset role')
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`)
  }
}

// Posts come back through to_jsonb so dates are the strings PostgREST sends the portal.
const createPost = (user: string, site: string) =>
  as(user, async () => {
    const [r] = await rows<{ post: Post }>(
      `insert into public.posts (site_id) values ($1) returning to_jsonb(posts.*) as post`,
      [site],
    )
    return r.post
  })

interface Draft {
  title?: string
  slug?: string
  excerpt?: string
  body?: object
  /** Days from today; negative is the past. */
  daysFromToday?: number
}

const saveDraft = (user: string, id: string, draft: Draft) =>
  as(user, () =>
    rows<{ id: string }>(
      `update public.posts set
         title = coalesce($2, title), slug = coalesce($3, slug), excerpt = coalesce($4, excerpt),
         body = coalesce($5::jsonb, body),
         published_on = coalesce(current_date + $6::int, published_on)
       where id = $1 returning id`,
      [id, draft.title ?? null, draft.slug ?? null, draft.excerpt ?? null,
        draft.body ? JSON.stringify(draft.body) : null, draft.daysFromToday ?? null],
    ),
  )

const publish = (user: string, id: string) =>
  as(user, async () => {
    const [r] = await rows<{ post: Post }>(`select to_jsonb(p.*) as post from public.publish_post($1) p`, [id])
    return r.post
  })

const unpublish = (user: string, id: string) =>
  as(user, async () => {
    const [r] = await rows<{ post: Post }>(`select to_jsonb(p.*) as post from public.unpublish_post($1) p`, [id])
    return r.post
  })

const READY: Draft = {
  title: 'Runner’s knee',
  slug: 'runners-knee',
  excerpt: 'What it is and how to ease it.',
  body: article('Rest it.'),
}

/** A post with everything publish_post() asks for. */
async function readyPost(user: string, site: string, over: Draft = {}) {
  const post = await createPost(user, site)
  await saveDraft(user, post.id, { ...READY, ...over })
  return post.id
}

/** What the client site's build receives. */
const siteReads = (slug: string) =>
  as(null, async () =>
    (await rows<{ post: PublishedSnapshot }>(`select p as post from public.published_posts($1) p`, [slug])).map(
      (r) => r.post,
    ),
  )

const rebuilds = async () => (await rows<{ url: string }>('select url from net.calls order by id')).map((r) => r.url)
const forgetRebuilds = () => db.exec('truncate net.calls')

/** The row as the database holds it, bypassing row-level security. */
const stored = async (id: string) =>
  (await rows<{ post: Post | null }>(`select (select to_jsonb(p.*) from public.posts p where id = $1) as post`, [id]))[0]
    .post

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SUPABASE_STUB)
  for (const file of readdirSync(MIGRATIONS).sort()) {
    let sql = readFileSync(new URL(file, MIGRATIONS), 'utf8')
    if (file.endsWith('_init.sql')) {
      if (!sql.includes(PG_NET)) throw new Error('The init migration no longer loads pg_net the way this harness expects.')
      sql = sql.replace(PG_NET, '')
    }
    await db.exec(sql)
  }
})

afterAll(() => db.close())

beforeEach(async () => {
  await db.exec('truncate auth.users, public.sites, net.calls cascade')
  const user = async (email: string) =>
    (await rows<{ id: string }>('insert into auth.users (email) values ($1) returning id', [email]))[0].id
  const site = async (slug: string, name: string) =>
    (await rows<{ id: string }>('insert into public.sites (slug, name) values ($1, $2) returning id', [slug, name]))[0].id

  admin = await user('regan@agency.test')
  oliver = await user('oliver@orpington.test')
  kate = await user('kate@knight.test')
  stranger = await user('stranger@elsewhere.test')
  orpington = await site('orpington-osteopaths', 'Orpington Osteopaths')
  knight = await site('knight-osteopathy', 'Knight Osteopathy')

  await db.query('insert into public.admins (user_id) values ($1)', [admin])
  await db.query('insert into public.site_members (site_id, user_id) values ($1, $2), ($3, $4)', [
    orpington, oliver, knight, kate,
  ])
  await as(admin, async () => {
    await rows('select public.admin_set_deploy_hook($1, $2)', [orpington, ORPINGTON_HOOK])
    await rows('select public.admin_set_deploy_hook($1, $2)', [knight, KNIGHT_HOOK])
  })
})

describe('who can touch a site’s posts', () => {
  it('lets a member write a post for their own site', async () => {
    const post = await createPost(oliver, orpington)
    expect(post).toMatchObject({ site_id: orpington, title: '', slug: '', published: null, published_at: null })
  })

  it('shows a member only their own site’s posts', async () => {
    const mine = await createPost(oliver, orpington)
    await createPost(kate, knight)
    const seen = await as(oliver, () => rows<{ id: string }>('select id from public.posts'))
    expect(seen.map((r) => r.id)).toEqual([mine.id])
  })

  it('shows a member only their own site', async () => {
    const seen = await as(oliver, () => rows<{ slug: string }>('select slug from public.sites'))
    expect(seen.map((r) => r.slug)).toEqual(['orpington-osteopaths'])
  })

  it('refuses a post written into someone else’s site', async () => {
    await expect(createPost(oliver, knight)).rejects.toMatchObject({ code: '42501' })
  })

  it('leaves another site’s post untouched when a member tries to edit it', async () => {
    const theirs = await createPost(kate, knight)
    const changed = await saveDraft(oliver, theirs.id, { title: 'Hijacked' })
    expect(changed).toEqual([])
    expect((await stored(theirs.id))?.title).toBe('')
  })

  it('leaves another site’s post in place when a member tries to delete it', async () => {
    const theirs = await createPost(kate, knight)
    await as(oliver, () => rows('delete from public.posts where id = $1', [theirs.id]))
    expect(await stored(theirs.id)).not.toBeNull()
  })

  it('gives an account with no site nothing at all', async () => {
    await createPost(oliver, orpington)
    expect(await as(stranger, () => rows('select id from public.posts'))).toEqual([])
    expect(await as(stranger, () => rows('select id from public.sites'))).toEqual([])
    await expect(createPost(stranger, orpington)).rejects.toMatchObject({ code: '42501' })
  })

  it('lets an agency admin see and edit every site’s posts', async () => {
    const a = await createPost(oliver, orpington)
    const b = await createPost(kate, knight)
    const seen = await as(admin, () => rows<{ id: string }>('select id from public.posts'))
    expect(seen.map((r) => r.id).sort()).toEqual([a.id, b.id].sort())
    expect(await saveDraft(admin, b.id, { title: 'Fixed a typo' })).toHaveLength(1)
  })

  it('keeps the posts table closed to the public anon key', async () => {
    await createPost(oliver, orpington)
    await expect(as(null, () => rows('select id from public.posts'))).rejects.toMatchObject({ code: '42501' })
  })
})

describe('saving a draft', () => {
  it('records when the draft last changed', async () => {
    const post = await createPost(oliver, orpington)
    await db.query(`update public.posts set updated_at = now() - interval '1 day' where id = $1`, [post.id])
    const before = (await stored(post.id))!.updated_at
    await saveDraft(oliver, post.id, { title: 'Runner’s knee' })
    expect((await stored(post.id))!.updated_at > before).toBe(true)
  })

  it('refuses a second post with the same web address on one site', async () => {
    await readyPost(oliver, orpington)
    const second = await createPost(oliver, orpington)
    // 23505 is what the editor turns into "Another post already uses this web address."
    await expect(saveDraft(oliver, second.id, { slug: 'runners-knee' })).rejects.toMatchObject({ code: '23505' })
  })

  it('allows the same web address on two different sites', async () => {
    await readyPost(oliver, orpington)
    await expect(readyPost(kate, knight)).resolves.toBeTruthy()
  })

  it('allows any number of drafts nobody has named yet', async () => {
    await createPost(oliver, orpington)
    await expect(createPost(oliver, orpington)).resolves.toBeTruthy()
  })
})

describe('publishing', () => {
  it('freezes the draft into the snapshot the website reads', async () => {
    const id = await readyPost(oliver, orpington, { daysFromToday: 0 })
    const post = await publish(oliver, id)
    expect(post.published).toEqual({
      slug: 'runners-knee',
      title: 'Runner’s knee',
      excerpt: 'What it is and how to ease it.',
      publishedAt: post.published_on,
      body: article('Rest it.'),
    })
    expect(post.published_at).not.toBeNull()
  })

  it('reads as Published in the portal straight afterwards', async () => {
    const post = await publish(oliver, await readyPost(oliver, orpington))
    expect(statusOf(post)).toBe('published')
  })

  it('keeps later edits out of the snapshot until Publish is pressed again', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await saveDraft(oliver, id, { title: 'Runner’s knee, explained' })

    const edited = (await stored(id))!
    expect(edited.published?.title).toBe('Runner’s knee')
    expect(statusOf(edited)).toBe('changed')

    const republished = await publish(oliver, id)
    expect(republished.published?.title).toBe('Runner’s knee, explained')
  })

  it.each([
    ['a title', { title: '   ' }, 'Add a title before publishing.'],
    ['a web address', { slug: '' }, 'Add a web address before publishing.'],
    ['a valid web address', { slug: 'Runners Knee' }, 'Add a web address before publishing.'],
    ['a summary', { excerpt: '  ' }, 'Add a summary before publishing.'],
    ['an article', { body: { type: 'doc', content: [] } }, 'Write the article before publishing.'],
  ] as [string, Draft, string][])('asks for %s first', async (_what, gap, message) => {
    const post = await createPost(oliver, orpington)
    // Written field by field, as coalesce() in saveDraft can't blank a value.
    const draft = { ...READY, ...gap }
    await as(oliver, () =>
      rows('update public.posts set title = $2, slug = $3, excerpt = $4, body = $5::jsonb where id = $1', [
        post.id, draft.title, draft.slug, draft.excerpt, JSON.stringify(draft.body),
      ]),
    )
    await expect(publish(oliver, post.id)).rejects.toThrow(message)
    expect((await stored(post.id))!.published).toBeNull()
  })

  // Tiptap never saves an empty content array: a blank article is one empty
  // paragraph, which publish_post() currently lets through.
  it.todo('asks for an article when the editor holds only an empty paragraph')

  it('won’t let a member set the live snapshot by hand', async () => {
    const id = await readyPost(oliver, orpington)
    const forged = JSON.stringify({ slug: 'x', title: 'Forged', excerpt: 'x', publishedAt: '2026-01-01', body: {} })
    await expect(
      as(oliver, () => rows('update public.posts set published = $2::jsonb where id = $1', [id, forged])),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      as(oliver, () => rows('insert into public.posts (site_id, published) values ($1, $2::jsonb)', [orpington, forged])),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('tells a member of another site the post doesn’t exist', async () => {
    const id = await readyPost(kate, knight)
    await expect(publish(oliver, id)).rejects.toMatchObject({ code: 'P0002', message: 'Post not found' })
    await expect(unpublish(oliver, id)).rejects.toMatchObject({ code: 'P0002', message: 'Post not found' })
    expect((await stored(id))!.published).toBeNull()
  })

  it('is closed to the public anon key', async () => {
    const id = await readyPost(oliver, orpington)
    await expect(publish(null as unknown as string, id)).rejects.toMatchObject({ code: '42501' })
  })

  it('lets an agency admin publish on a client’s behalf', async () => {
    const post = await publish(admin, await readyPost(oliver, orpington))
    expect(post.published?.slug).toBe('runners-knee')
  })

  it('clears the snapshot on unpublish and keeps the draft', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    const post = await unpublish(oliver, id)
    expect(post).toMatchObject({ published: null, published_at: null, title: 'Runner’s knee' })
    expect(statusOf(post)).toBe('draft')
  })
})

describe('rebuilding the client’s website', () => {
  it('calls the site’s deploy hook when a post is published', async () => {
    const id = await readyPost(oliver, orpington)
    await forgetRebuilds()
    await publish(oliver, id)
    expect(await rebuilds()).toEqual([ORPINGTON_HOOK])
  })

  it('rebuilds only the site the post belongs to', async () => {
    await publish(kate, await readyPost(kate, knight))
    expect(await rebuilds()).toEqual([KNIGHT_HOOK])
  })

  it('doesn’t rebuild for drafts or autosaves', async () => {
    const id = await readyPost(oliver, orpington)
    await saveDraft(oliver, id, { title: 'Still typing' })
    expect(await rebuilds()).toEqual([])
  })

  it('doesn’t rebuild when a published post’s draft is edited', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await forgetRebuilds()
    await saveDraft(oliver, id, { title: 'Not live yet' })
    expect(await rebuilds()).toEqual([])
  })

  it('rebuilds again when changes are published', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await saveDraft(oliver, id, { title: 'Now live' })
    await forgetRebuilds()
    await publish(oliver, id)
    expect(await rebuilds()).toEqual([ORPINGTON_HOOK])
  })

  it('doesn’t rebuild when Publish changes nothing', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await forgetRebuilds()
    await publish(oliver, id)
    expect(await rebuilds()).toEqual([])
  })

  it('rebuilds when a post is taken off the website', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await forgetRebuilds()
    await unpublish(oliver, id)
    expect(await rebuilds()).toEqual([ORPINGTON_HOOK])
  })

  it('rebuilds when a published post is deleted', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await forgetRebuilds()
    await as(oliver, () => rows('delete from public.posts where id = $1', [id]))
    expect(await stored(id)).toBeNull()
    expect(await rebuilds()).toEqual([ORPINGTON_HOOK])
  })

  it('doesn’t rebuild when a draft is deleted', async () => {
    const id = await readyPost(oliver, orpington)
    await as(oliver, () => rows('delete from public.posts where id = $1', [id]))
    expect(await stored(id)).toBeNull()
    expect(await rebuilds()).toEqual([])
  })

  it('still publishes when the site has no deploy hook yet', async () => {
    await as(admin, () => rows('select public.admin_set_deploy_hook($1, $2)', [orpington, '']))
    const post = await publish(oliver, await readyPost(oliver, orpington))
    expect(post.published).not.toBeNull()
    expect(await rebuilds()).toEqual([])
  })
})

describe('the deploy hook secret', () => {
  it('can’t be read by clients or by admins through the API', async () => {
    for (const who of [oliver, admin]) {
      await expect(as(who, () => rows('select * from private.site_hooks'))).rejects.toMatchObject({ code: '42501' })
    }
  })

  it('can only be set by an admin', async () => {
    await expect(
      as(oliver, () => rows('select public.admin_set_deploy_hook($1, $2)', [orpington, 'https://evil.test/hook'])),
    ).rejects.toThrow('Admins only')
    await expect(
      as(oliver, () => rows('select public.admin_has_deploy_hook($1)', [orpington])),
    ).rejects.toThrow('Admins only')
  })

  it('tells an admin whether one is set, without revealing it', async () => {
    const has = () =>
      as(admin, async () => (await rows<{ has: boolean }>('select public.admin_has_deploy_hook($1) as has', [orpington]))[0].has)
    expect(await has()).toBe(true)
    await as(admin, () => rows('select public.admin_set_deploy_hook($1, $2)', [orpington, '  ']))
    expect(await has()).toBe(false)
  })

  it('must be an https address', async () => {
    await expect(
      as(admin, () => rows('select public.admin_set_deploy_hook($1, $2)', [orpington, 'http://insecure.test/hook'])),
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('is replaced, not duplicated, when a new one is pasted', async () => {
    const replacement = 'https://api.vercel.com/v1/integrations/deploy/orpington-2'
    await as(admin, () => rows('select public.admin_set_deploy_hook($1, $2)', [orpington, replacement]))
    await publish(oliver, await readyPost(oliver, orpington))
    expect(await rebuilds()).toEqual([replacement])
  })
})

describe('what the client’s website reads', () => {
  it('gets published posts with the public anon key', async () => {
    await publish(oliver, await readyPost(oliver, orpington))
    expect(await siteReads('orpington-osteopaths')).toEqual([
      expect.objectContaining({ slug: 'runners-knee', title: 'Runner’s knee', body: article('Rest it.') }),
    ])
  })

  it('never gets drafts', async () => {
    await readyPost(oliver, orpington)
    expect(await siteReads('orpington-osteopaths')).toEqual([])
  })

  it('gets the published version, not edits still in draft', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await saveDraft(oliver, id, { title: 'Half-finished rewrite', body: article('TODO') })
    const [live] = await siteReads('orpington-osteopaths')
    expect(live).toMatchObject({ title: 'Runner’s knee', body: article('Rest it.') })
  })

  it('never gets another site’s posts', async () => {
    await publish(kate, await readyPost(kate, knight))
    expect(await siteReads('orpington-osteopaths')).toEqual([])
    expect(await siteReads('knight-osteopathy')).toHaveLength(1)
  })

  it('loses a post once it is unpublished', async () => {
    const id = await readyPost(oliver, orpington)
    await publish(oliver, id)
    await unpublish(oliver, id)
    expect(await siteReads('orpington-osteopaths')).toEqual([])
  })

  it('holds back a post dated in the future', async () => {
    await publish(oliver, await readyPost(oliver, orpington, { slug: 'next-week', daysFromToday: 7 }))
    await publish(oliver, await readyPost(oliver, orpington, { slug: 'today', daysFromToday: 0 }))
    expect((await siteReads('orpington-osteopaths')).map((p) => p.slug)).toEqual(['today'])
  })

  it('lists the newest post first', async () => {
    await publish(oliver, await readyPost(oliver, orpington, { slug: 'last-month', daysFromToday: -30 }))
    await publish(oliver, await readyPost(oliver, orpington, { slug: 'yesterday', daysFromToday: -1 }))
    await publish(oliver, await readyPost(oliver, orpington, { slug: 'last-week', daysFromToday: -7 }))
    expect((await siteReads('orpington-osteopaths')).map((p) => p.slug)).toEqual(['yesterday', 'last-week', 'last-month'])
  })

  it('gets nothing for a site that doesn’t exist', async () => {
    await publish(oliver, await readyPost(oliver, orpington))
    expect(await siteReads('no-such-site')).toEqual([])
  })
})
