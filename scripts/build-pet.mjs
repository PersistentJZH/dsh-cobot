// Ship a universal macOS helper in the release tarball. Source checkouts on
// other hosts can still build and test the plugin without the Apple SDK.
import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'

if (process.platform === 'darwin') {
  const out = 'dist/CoBotPet'
  execFileSync('/usr/bin/clang', ['-fobjc-arc', '-Os', '-arch', 'x86_64', '-arch', 'arm64',
    '-mmacosx-version-min=12.0', '-framework', 'Cocoa', '-framework', 'ImageIO',
    '-framework', 'CoreGraphics', 'native/CoBotPet.m', '-o', out], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', out], { stdio: 'inherit' })
  chmodSync(out, 0o755)
}
