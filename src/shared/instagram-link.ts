export type InstagramLink = { kind: 'profile' | 'post'; name: string; url: string }

const reserved = new Set('about accounts ads api challenge developer developers direct directory emails explore graphql legal oauth p press privacy reel reels share stories tv web'.split(' '))

export function instagramLink(value: unknown): InstagramLink | null {
  if (typeof value !== 'string') return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || !/^(?:www\.|m\.)?instagram\.com$/i.test(url.host) || url.username || url.password) return null
  const post = /^\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]+)\/?$/i.exec(url.pathname)
  if (post) {
    const rawRoute = post[1].toLowerCase()
    const route = rawRoute === 'reels' ? 'reel' : rawRoute
    return { kind: 'post', name: post[2], url: `https://www.instagram.com/${route}/${post[2]}/` }
  }
  const profile = /^\/([\w.]{1,30})(?:\/(?:posts|reels|tagged|channel))?\/?$/i.exec(url.pathname)?.[1]
  if (!profile || !/\w/.test(profile) || profile.startsWith('.') || profile.endsWith('.') || profile.includes('..') || reserved.has(profile.toLowerCase())) return null
  return { kind: 'profile', name: profile, url: `https://www.instagram.com/${profile}/` }
}
