import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { instagramLink } from '../src/shared/instagram-link.ts'
import { instagramArgs, instagramAsset, parseInstagramProfileHtml } from '../src/main/instagram.ts'
import { isSupportedMediaPageUrl } from '../src/main/media-url.ts'

describe('instagramLink', () => {
  it('recognises profile URLs across hosts, tabs, and query strings', () => {
    deepStrictEqual(instagramLink('https://www.instagram.com/nasa/'), {
      kind: 'profile',
      name: 'nasa',
      url: 'https://www.instagram.com/nasa/'
    })
    deepStrictEqual(instagramLink('https://instagram.com/nat.geo_1?hl=en'), {
      kind: 'profile',
      name: 'nat.geo_1',
      url: 'https://www.instagram.com/nat.geo_1/'
    })
    deepStrictEqual(instagramLink('https://m.instagram.com/nasa/reels/'), {
      kind: 'profile',
      name: 'nasa',
      url: 'https://www.instagram.com/nasa/'
    })
    deepStrictEqual(instagramLink('https://www.instagram.com/nasa/tagged/'), {
      kind: 'profile',
      name: 'nasa',
      url: 'https://www.instagram.com/nasa/'
    })
  })

  it('recognises post, reel, and tv URLs with or without username prefix', () => {
    deepStrictEqual(instagramLink('https://www.instagram.com/p/C9xYz_12345/?img_index=2'), {
      kind: 'post',
      name: 'C9xYz_12345',
      url: 'https://www.instagram.com/p/C9xYz_12345/'
    })
    deepStrictEqual(instagramLink('https://www.instagram.com/nasa/reels/AbCdEf123/'), {
      kind: 'post',
      name: 'AbCdEf123',
      url: 'https://www.instagram.com/reel/AbCdEf123/'
    })
    deepStrictEqual(instagramLink('https://instagram.com/tv/XyZ-987'), {
      kind: 'post',
      name: 'XyZ-987',
      url: 'https://www.instagram.com/tv/XyZ-987/'
    })
  })

  it('rejects reserved routes, non-https URLs, credentials, and invalid usernames', () => {
    strictEqual(instagramLink('https://www.instagram.com/explore/'), null)
    strictEqual(instagramLink('https://www.instagram.com/accounts/'), null)
    strictEqual(instagramLink('https://www.instagram.com/direct/'), null)
    strictEqual(instagramLink('https://www.instagram.com/p/'), null)
    strictEqual(instagramLink('http://www.instagram.com/nasa/'), null)
    strictEqual(instagramLink('https://user:pass@www.instagram.com/nasa/'), null)
    strictEqual(instagramLink('https://notinstagram.com/nasa/'), null)
    strictEqual(instagramLink('https://www.instagram.com/.hidden/'), null)
    strictEqual(instagramLink('https://www.instagram.com/trailing./'), null)
    strictEqual(instagramLink('https://www.instagram.com/two..dots/'), null)
    strictEqual(instagramLink(null), null)
  })
})

describe('instagramArgs', () => {
  it('requests all profile sections for profile links and omits include for single posts', () => {
    const profile = instagramLink('https://www.instagram.com/nasa/')!
    const profileArgs = instagramArgs(profile, 'none')
    ok(profileArgs.includes('extractor.instagram.include=posts,reels,avatar,stories,highlights'))
    ok(profileArgs.includes('extractor.instagram.videos=merged'))
    ok(profileArgs.includes('extractor.instagram.audio=true'))
    ok(!profileArgs.includes('--cookies-from-browser'))
    strictEqual(profileArgs.at(-1), 'https://www.instagram.com/nasa/')

    const post = instagramLink('https://www.instagram.com/p/C9xYz_12345/')!
    const postArgs = instagramArgs(post, 'firefox')
    ok(!postArgs.some((arg) => arg.includes('extractor.instagram.include=')))
    const cookieIndex = postArgs.indexOf('--cookies-from-browser')
    ok(cookieIndex >= 0)
    strictEqual(postArgs[cookieIndex + 1], 'firefox/instagram.com')
    strictEqual(postArgs.at(-1), 'https://www.instagram.com/p/C9xYz_12345/')
  })
})

describe('instagramAsset', () => {
  it('parses valid photo, video, audio, and avatar lines from Instagram CDNs', () => {
    const photo = instagramAsset('C9xYz123\t3456789012_12345\tJPG\thttps://scontent-iad3-1.cdninstagram.com/v/t51.2885-15/item.jpg')
    deepStrictEqual(photo, {
      postKey: 'C9xYz123',
      id: '3456789012_12345',
      variant: {
        url: 'https://scontent-iad3-1.cdninstagram.com/v/t51.2885-15/item.jpg',
        filename: '3456789012_12345.jpg',
        thumbnailUrl: 'https://scontent-iad3-1.cdninstagram.com/v/t51.2885-15/item.jpg',
        label: '3456789012_12345.jpg',
        container: 'jpg',
        estimatedSize: null,
        height: null,
        bandwidth: null,
        codecs: null
      }
    })

    const videoWithPoster = instagramAsset(
      'C9xYz123\t3456789012_999\tmp4\thttps://scontent.cdninstagram.com/v/reel.mp4\thttps://scontent.cdninstagram.com/v/poster.jpg'
    )
    strictEqual(videoWithPoster?.variant.thumbnailUrl, 'https://scontent.cdninstagram.com/v/poster.jpg')

    const legacyThreeCol = instagramAsset('3456789012_12345\tjpg\thttps://scontent-iad3-1.cdninstagram.com/v/item.jpg')
    strictEqual(legacyThreeCol?.postKey, '3456789012_12345')

    const avatar = instagramAsset('None\tavatar:98765\tjpg\thttps://instagram.fnyc1-1.fna.fbcdn.net/v/avatar.jpg')
    strictEqual(avatar?.postKey, 'avatar:98765')
    strictEqual(avatar?.variant.filename, 'avatar-98765.jpg')

    const audio = instagramAsset('C9xYz123\t3456789012_12345\tm4a\thttps://scontent.cdninstagram.com/v/audio.m4a')
    strictEqual(audio?.postKey, 'C9xYz123')
    strictEqual(audio?.variant.filename, '3456789012_12345.m4a')
  })

  it('rejects malformed lines, non-https URLs, ports, credentials, and foreign hosts', () => {
    strictEqual(instagramAsset(''), null)
    strictEqual(instagramAsset('missing-fields\tjpg'), null)
    strictEqual(instagramAsset('../escape\tjpg\thttps://scontent.cdninstagram.com/a.jpg'), null)
    strictEqual(instagramAsset('12345\tjpg\thttp://scontent.cdninstagram.com/a.jpg'), null)
    strictEqual(instagramAsset('12345\tjpg\thttps://scontent.cdninstagram.com:8443/a.jpg'), null)
    strictEqual(instagramAsset('12345\tjpg\thttps://u:p@scontent.cdninstagram.com/a.jpg'), null)
    strictEqual(instagramAsset('12345\tjpg\thttps://evil.example.com/a.jpg'), null)
  })
})

describe('parseInstagramProfileHtml', () => {
  it('extracts display name and CDN avatar URL from og meta tags', () => {
    const link = instagramLink('https://www.instagram.com/nasa/')!
    const html = `
      <meta property="og:image" content="https://scontent.cdninstagram.com/v/avatar.jpg?a=1&amp;b=2" />
      <meta property="og:title" content="NASA (&#064;nasa) &#x2022; Instagram photos and videos" />
    `
    deepStrictEqual(parseInstagramProfileHtml(html, link), {
      username: 'nasa',
      displayName: 'NASA',
      avatarUrl: 'https://scontent.cdninstagram.com/v/avatar.jpg?a=1&b=2',
      url: 'https://www.instagram.com/nasa/'
    })
  })

  it('ignores non-Instagram og:image hosts and falls back to username on login pages', () => {
    const link = instagramLink('https://www.instagram.com/private_user/')!
    const html = `
      <meta property="og:image" content="https://evil.example.com/pic.jpg" />
      <meta property="og:title" content="Instagram" />
    `
    deepStrictEqual(parseInstagramProfileHtml(html, link), {
      username: 'private_user',
      displayName: 'private_user',
      avatarUrl: null,
      url: 'https://www.instagram.com/private_user/'
    })
  })
})

describe('isSupportedMediaPageUrl for Instagram', () => {
  it('accepts Instagram profiles and posts and rejects reserved routes', () => {
    ok(isSupportedMediaPageUrl('https://www.instagram.com/nasa/'))
    ok(isSupportedMediaPageUrl('https://www.instagram.com/nasa/reels/'))
    ok(isSupportedMediaPageUrl('https://www.instagram.com/p/C9xYz_12345/'))
    strictEqual(isSupportedMediaPageUrl('https://www.instagram.com/explore/'), false)
  })
})
