import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('..', import.meta.url)

test('core.autocrlf が true の PC でも、文字のファイルは LF で取り出される', { skip: !existsSync(new URL('.git', root)) && 'git の作業ツリーではない' }, () => {
  // 「i/lf w/lf attr/text=auto eol=lf<TAB>名前」の並び。ビルドし直して消えた docs/ のファイルでは w/ が空になる
  const files = execFileSync('git', ['ls-files', '--eol'], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  assert.match(files.find(f => f.endsWith('src/audio/capture.worklet.js'))!, /attr\/text=auto eol=lf\s/)
  assert.deepEqual(files.filter(f => /^\S+ +w\/(crlf|mixed)|^i\/(crlf|mixed)/.test(f)), [], 'CRLF が残っています。直し方は HANDOFF.md')
})
