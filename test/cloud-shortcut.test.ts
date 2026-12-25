import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CLOUD_SHORTCUT_EXTENSIONS,
  parseCloudShortcut
} from '../src/renderer/src/editor/modes/office/cloud-shortcut-parser.ts'

test('parseCloudShortcut parses direct URL, email, doc_id, and resource_id for .gdoc/.gsheet/.gslides', () => {
  const gdoc = parseCloudShortcut(
    JSON.stringify({
      url: 'https://docs.google.com/open?id=1AbCdEfGhIjKlMnOp',
      doc_id: '1AbCdEfGhIjKlMnOp',
      email: 'alice@example.com',
      resource_id: 'document:1AbCdEfGhIjKlMnOp'
    }),
    'gdoc',
    'Architecture Spec.gdoc'
  )
  assert.equal(gdoc.valid, true)
  assert.equal(gdoc.title, 'Architecture Spec')
  assert.equal(gdoc.service.serviceName, 'Google Docs')
  assert.equal(gdoc.url, 'https://docs.google.com/open?id=1AbCdEfGhIjKlMnOp')
  assert.equal(gdoc.docId, '1AbCdEfGhIjKlMnOp')
  assert.equal(gdoc.email, 'alice@example.com')
  assert.equal(gdoc.resourceId, 'document:1AbCdEfGhIjKlMnOp')
  assert.equal(gdoc.parseError, undefined)

  const gsheet = parseCloudShortcut(
    JSON.stringify({ doc_id: 'sheet_999', email: 'bob@example.com', resource_key: 'rk_1' }),
    '.GSHEET',
    'Q4 Forecast.gsheet'
  )
  assert.equal(gsheet.valid, true)
  assert.equal(gsheet.service.serviceName, 'Google Sheets')
  assert.equal(gsheet.url, 'https://docs.google.com/spreadsheets/d/sheet_999/edit')
  assert.equal(gsheet.resourceId, 'rk_1')

  const gmap = parseCloudShortcut(
    JSON.stringify({ doc_id: 'map_42' }),
    'gmap',
    'Sites.gmap'
  )
  assert.equal(gmap.valid, true)
  assert.equal(gmap.service.serviceName, 'Google My Maps')
  assert.equal(gmap.url, 'https://www.google.com/maps/d/edit?mid=map_42')
})

test('parseCloudShortcut supports all 8 Google Workspace shortcut extensions', () => {
  assert.equal(CLOUD_SHORTCUT_EXTENSIONS.length, 8)
  for (const ext of CLOUD_SHORTCUT_EXTENSIONS) {
    const res = parseCloudShortcut(
      JSON.stringify({ doc_id: `id_${ext}` }),
      ext,
      `Sample.${ext}`
    )
    assert.equal(res.valid, true, `expected .${ext} to parse validly`)
    assert.ok(res.url?.startsWith('https://'), `expected https URL for .${ext}`)
    assert.equal(res.service.ext, ext)
  }
})

test('parseCloudShortcut rejects unsafe URL protocols and handles malformed inputs safely', () => {
  // Unsafe javascript: URL without doc_id must be rejected
  const xss = parseCloudShortcut(
    JSON.stringify({ url: 'javascript:alert(1)' }),
    'gdoc',
    'Evil.gdoc'
  )
  assert.equal(xss.valid, false)
  assert.equal(xss.url, null)
  assert.ok(xss.parseError)

  // Unsafe URL WITH valid doc_id falls back to safe reconstructed https URL
  const fallback = parseCloudShortcut(
    JSON.stringify({ url: 'file:///etc/passwd', doc_id: 'safe123' }),
    'gslides',
    'Deck.gslides'
  )
  assert.equal(fallback.valid, true)
  assert.equal(fallback.url, 'https://docs.google.com/presentation/d/safe123/edit')

  // Empty, invalid JSON, and non-object JSON
  assert.equal(parseCloudShortcut('', 'gdoc', 'Empty.gdoc').valid, false)
  assert.equal(parseCloudShortcut('{not json', 'gsheet', 'Bad.gsheet').valid, false)
  assert.equal(parseCloudShortcut('["array"]', 'gdoc', 'Arr.gdoc').valid, false)
})
