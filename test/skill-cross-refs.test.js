import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const skillPaths = [
  'SKILL.md',
  'docs/SKILL.v2.md',
  'skills/402index/SKILL.md',
  'packages/cli/SKILL.md',
]

describe('skill-cross-refs', () => {
  it('all internal cross-references match a known heading across all SKILL.md copies', () => {
    const violations = []
    for (const relPath of skillPaths) {
      const content = readFileSync(join(ROOT, relPath), 'utf8')
      const lines = content.split('\n')

      // Extract headings (lines matching ^#{1,6}\s+(.+)$)
      const headings = new Set()
      for (const line of lines) {
        const m = line.match(/^#{1,6}\s+(.+)$/)
        if (m) headings.add(m[1].trim().toLowerCase())
      }

      // Extract internal cross-references — phrases that name a specific section.
      const refPatterns = [
        /(?:skip to|use|from) the ([A-Z][A-Za-z -]+?) section/g,
        /skip to ([A-Z][A-Za-z -]+?)(?:\s+or\b|[.,]|\s*$)/g,
      ]

      // Also detect any "Tested Quick Start" — this was a known dangling reference
      const TESTED_QS = 'Tested Quick Start'

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        for (const pat of refPatterns) {
          pat.lastIndex = 0
          let m
          while ((m = pat.exec(line)) !== null) {
            const ref = m[1].trim()
            if (!headings.has(ref.toLowerCase())) {
              violations.push(`${relPath}:${i + 1}: reference "${ref}" does not match any heading`)
            }
          }
        }
        if (line.includes(TESTED_QS)) {
          violations.push(`${relPath}:${i + 1}: contains "${TESTED_QS}" which is not a valid heading`)
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found ${violations.length} dangling cross-reference(s):\n${violations.join('\n')}`
    )
  })
})
