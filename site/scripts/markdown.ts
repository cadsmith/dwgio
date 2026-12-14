import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fromHighlighter } from '@shikijs/markdown-it/core'
import MarkdownIt from 'markdown-it'
import alerts from 'markdown-it-github-alerts'
import type { Plugin } from 'vite'
import { figure, highlighter, labelOf, themes } from './highlight.ts'

type Part = { id: string; title: string; html: string }

const md = MarkdownIt({ html: true, typographer: true })
md.use(alerts)
md.use(fromHighlighter(highlighter, { themes, defaultColor: false, transformers: [figure] }))
md.renderer.rules.table_open = () => '<div class="table-scroll"><table>\n'
md.renderer.rules.table_close = () => '</table></div>\n'

// A page links another as /tutorials/styles/, below wherever the site is served, or as a relative
// Markdown file, as GitHub reads it; either becomes the page's address on the site.
let base = '/'
const docs = resolve(import.meta.dirname, '../../docs')
const folders = /^(guide|tutorials|entities|concepts)$/

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

// A section heading's title and its {#id}, parsed by hand so a long line cannot make a regex backtrack.
const section = (text: string): { title: string; id: string; given?: string } | undefined => {
  let title = text.trimEnd()
  let given: string | undefined
  if (title.endsWith('}')) {
    const brace = title.lastIndexOf('{#')
    if (brace > 0) {
      const before = title.slice(0, brace)
      const id = title.slice(brace + 2, -1)
      if (before.trimEnd() && /\s$/.test(before) && /^[\w-]+$/.test(id)) {
        title = before.trimEnd()
        given = id
      }
    }
  }
  return title ? { title, id: given ?? slug(title), given } : undefined
}

// GitHub keeps {#id} in the heading text when it makes the anchor, so its slug for a section
// differs from the id in the braces; a relative Markdown link may name either.
const github = (title: string) =>
  title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')

const follow = (file: string, href: string): string | undefined => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/') || href.startsWith('#')) return
  const cut = href.indexOf('#')
  const target = cut === -1 ? href : href.slice(0, cut)
  if (!target.endsWith('.md')) return
  const source = resolve(dirname(file), decodeURIComponent(target))
  const [folder, name, ...rest] = relative(docs, source).split(sep)
  if (rest.length > 0 || !folders.test(folder) || !name?.endsWith('.md') || !existsSync(source)) return
  let fragment = cut === -1 ? '' : href.slice(cut)
  if (fragment) {
    const wanted = decodeURIComponent(fragment.slice(1))
    for (const line of readFileSync(source, 'utf8').split('\n')) {
      if (!line.startsWith('## ')) continue
      const named = section(line.slice(3))
      if (!named) continue
      const { title, id, given } = named
      if (wanted === id || wanted === slug(title) || wanted === github(given ? `${title} {#${given}}` : title)) {
        fragment = `#${id}`
        break
      }
    }
  }
  return `${base}${folder}/${name.slice(0, -3)}/${fragment}`
}

md.renderer.rules.link_open = (tokens, index, options, env, self) => {
  const href = tokens[index].attrGet('href')
  if (typeof href === 'string') {
    if (href.startsWith('/') && !href.startsWith('//')) tokens[index].attrSet('href', base + href.slice(1))
    else {
      const file = (env as { file?: unknown } | undefined)?.file
      if (typeof file === 'string') {
        const followed = follow(file, href)
        if (followed) tokens[index].attrSet('href', followed)
      }
    }
  }
  return self.renderToken(tokens, index, options)
}

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

let groups = 0

// Tabs over the fences of a code group. Only the selected tab is in the tab order; the app moves the
// selection on a click and with the arrow, Home and End keys.
const group = (body: string): string => {
  const fences = [...body.matchAll(/```(\w+)([^\n]*)\n([^]*?)```/g)]
  const id = `group-${++groups}`
  const tabs = fences
    .map(
      ([, lang, meta], index) =>
        `<button type="button" role="tab" id="${id}-tab-${index}" aria-controls="${id}-panel-${index}" data-tab="${index}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}">${escape(labelOf(lang, meta))}</button>`,
    )
    .join('')
  const blocks = fences
    .map(
      ([whole], index) =>
        `<div class="code-block" role="tabpanel" id="${id}-panel-${index}" aria-labelledby="${id}-tab-${index}" data-block="${index}"${index === 0 ? '' : ' hidden'}>${md.render(whole)}</div>`,
    )
    .join('')
  return `<div class="code-group" id="${id}"><div class="code-tabs" role="tablist">${tabs}</div>${blocks}</div>`
}

const render = (source: string, file?: string): string => {
  const held: string[] = []
  const marked = source.replace(/^::: code-group\n([^]*?)\n:::\s*$/gm, (_, body: string) => {
    held.push(group(body))
    return `<!--group ${held.length - 1}-->`
  })
  return md.render(marked, { file }).replace(/<!--group (\d+)-->/g, (_, index: string) => held[Number(index)])
}

// A part's prose as plain words for the search: no code, markup or link targets.
const words = (markdown: string) =>
  markdown
    .replace(/```[^]*?```/g, ' ')
    .replace(/^:::.*$/gm, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_|>#{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const sectioned = (source: string) => {
  const parts: { id: string; title: string; text: string }[] = []
  for (const block of source.split(/^## /m).slice(1)) {
    const [line, ...body] = block.split('\n')
    const named = section(line)
    if (named) parts.push({ id: named.id, title: named.title, text: words(body.join('\n')) })
  }
  return parts
}

export const page = (source: string, file?: string) => {
  const lines = source.split('\n')
  const title = lines.find((line) => line.startsWith('# '))?.slice(2).trim() ?? ''
  const parts: Part[] = []
  const lead: string[] = []
  let current: { id: string; title: string; lines: string[] } | undefined
  const close = () => {
    if (current) parts.push({ id: current.id, title: current.title, html: render(current.lines.join('\n'), file) })
  }
  for (const line of lines) {
    if (line.startsWith('# ')) continue
    if (line.startsWith('## ')) {
      const named = section(line.slice(3))
      if (named) {
        close()
        current = { id: named.id, title: named.title, lines: [] }
        continue
      }
    }
    if (current) current.lines.push(line)
    else lead.push(line)
  }
  close()
  return { title, lead: render(lead.join('\n'), file), parts }
}

export const markdown = (): Plugin => ({
  name: 'dwgio-markdown',
  configResolved(config) {
    base = config.base
  },
  // A page imported with ?outline keeps its sections' names and drops their text; with ?search, each
  // section's words, without code or markup.
  transform(source, id) {
    const [file, query] = id.split('?')
    if (!file.endsWith('.md')) return null
    if (query === 'search') return { code: `export default ${JSON.stringify(sectioned(source))}`, map: null }
    const whole = page(source, file)
    const kept = query === 'outline' ? { ...whole, parts: whole.parts.map(({ id: part, title }) => ({ id: part, title })) } : whole
    return { code: `export default ${JSON.stringify(kept)}`, map: null }
  },
})
