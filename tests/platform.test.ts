import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolveInstagramInput, resolveXInput, resolveYouTubeInput, taskPlatform } from '../src/shared/platform.ts'
import { xProfileUrl } from '../src/shared/x-post.ts'

describe('taskPlatform', () => {
  it('classifies YouTube, Instagram, and X downloads', () => {
    assert.equal(
      taskPlatform({ url: 'https://rr1---sn.googlevideo.com/video', sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      'youtube'
    )
    assert.equal(
      taskPlatform({ url: 'https://scontent.cdninstagram.com/v/photo.jpg', sourceUrl: 'https://www.instagram.com/nasa/' }),
      'instagram'
    )
    assert.equal(
      taskPlatform({ url: 'https://example.com/file.jpg', groupFolder: 'Instagram/nasa' }),
      'instagram'
    )
    assert.equal(
      taskPlatform({ url: 'https://pbs.twimg.com/media/abc.jpg', sourceUrl: 'https://x.com/nasa/status/1234567890' }),
      'x'
    )
    assert.equal(
      taskPlatform({ url: 'https://example.com/archive.zip' }),
      null
    )
  })
})

describe('resolveInstagramInput', () => {
  it('turns usernames and shorthand into canonical Instagram URLs', () => {
    assert.equal(resolveInstagramInput('nasa'), 'https://www.instagram.com/nasa/')
    assert.equal(resolveInstagramInput('@nasa'), 'https://www.instagram.com/nasa/')
    assert.equal(resolveInstagramInput('instagram.com/nasa'), 'https://www.instagram.com/nasa/')
    assert.equal(resolveInstagramInput('https://www.instagram.com/p/C9abc12345/'), 'https://www.instagram.com/p/C9abc12345/')
    assert.equal(resolveInstagramInput('not a handle'), null)
    assert.equal(resolveInstagramInput(''), null)
  })
})

describe('resolveXInput', () => {
  it('turns handles, status shorthand, and links into canonical X URLs', () => {
    assert.equal(resolveXInput('nasa'), 'https://x.com/nasa')
    assert.equal(resolveXInput('@nasa'), 'https://x.com/nasa')
    assert.equal(resolveXInput('nasa/status/1234567890'), 'https://x.com/nasa/status/1234567890')
    assert.equal(resolveXInput('https://twitter.com/nasa/status/1234567890'), 'https://x.com/nasa/status/1234567890')
    assert.equal(resolveXInput('x.com/nasa'), 'https://x.com/nasa')
    assert.equal(resolveXInput('https://example.com/file.zip'), null)
    assert.equal(resolveXInput(''), null)
  })
})

describe('resolveYouTubeInput', () => {
  it('turns handles and shorthand into canonical YouTube URLs', () => {
    assert.equal(resolveYouTubeInput('@nasa'), 'https://www.youtube.com/@nasa')
    assert.equal(resolveYouTubeInput('nasa'), 'https://www.youtube.com/@nasa')
    assert.equal(resolveYouTubeInput('youtube.com/@nasa'), 'https://youtube.com/@nasa')
    assert.equal(resolveYouTubeInput('https://youtu.be/dQw4w9WgXcQ'), 'https://youtu.be/dQw4w9WgXcQ')
    assert.equal(resolveYouTubeInput('https://example.com/video'), null)
    assert.equal(resolveYouTubeInput(''), null)
  })
})

describe('xProfileUrl', () => {
  it('recognizes Twitter/X profile URLs and rejects reserved routes', () => {
    assert.deepEqual(xProfileUrl('https://x.com/nasa'), { username: 'nasa', url: 'https://x.com/nasa/media' })
    assert.deepEqual(xProfileUrl('https://twitter.com/nasa/media'), { username: 'nasa', url: 'https://x.com/nasa/media' })
    assert.equal(xProfileUrl('https://x.com/home'), null)
    assert.equal(xProfileUrl('https://x.com/nasa/status/1234567890'), null)
  })
})
