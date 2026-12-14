import { describe, expect, it } from 'vitest'

import {
  assessQuota,
  detectPermanentDeleteRisk,
  resetQuotaCache,
  type RegistryReader,
} from '../src/recycle'

const HKCU_POLICY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer'
const HKLM_POLICY = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer'
const VOLUME = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\{vol}'

describe('audit fix: invalid quota sizes are unknown', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])(
    'rejects size %s before consulting a quota',
    (size) => {
      resetQuotaCache()
      let consulted = false
      const result = assessQuota(size, {
        platform: 'win32',
        listVolumeKeys: () => {
          consulted = true
          return ['vol']
        },
        readCapacityMb: () => 100,
      })
      expect(result.status).toBe('unknown')
      expect(consulted).toBe(false)
    },
  )

  it('also rejects an invalid size when quota policy is not applicable', () => {
    expect(assessQuota(Number.NaN, { platform: 'linux' }).status).toBe('unknown')
    expect(assessQuota(-1, { platform: 'linux' }).status).toBe('unknown')
  })
})

describe('audit fix: permanent-delete policy reads both registry hives', () => {
  it('detects the HKLM legacy/enterprise policy when HKCU is clear', () => {
    const calls: string[] = []
    const read: RegistryReader = (key, name) => {
      calls.push(`${key}\\${name}`)
      if (key === HKLM_POLICY && name === 'NoRecycleFiles') return '1'
      if (key === HKCU_POLICY && name === 'NoRecycleFiles') return { kind: 'missing' }
      if (name === 'NukeOnDelete') return '0'
      return { kind: 'missing' }
    }

    const result = detectPermanentDeleteRisk({
      platform: 'win32',
      readRegistry: read,
      listVolumeKeys: () => [VOLUME],
    })

    expect(result.status).toBe('risky')
    expect(calls).toContain(`${HKLM_POLICY}\\NoRecycleFiles`)
  })

  it('does not turn a clear HKCU result into certainty when HKLM is unreadable', () => {
    const read: RegistryReader = (key, name) => {
      if (key === HKCU_POLICY && name === 'NoRecycleFiles') return '0'
      if (key === HKLM_POLICY && name === 'NoRecycleFiles') {
        return { kind: 'error', reason: 'HKLM access denied' }
      }
      if (name === 'NukeOnDelete') return '0'
      return { kind: 'missing' }
    }

    const result = detectPermanentDeleteRisk({
      platform: 'win32',
      readRegistry: read,
      listVolumeKeys: () => [VOLUME],
    })

    expect(result.status).toBe('unknown')
    expect(result.reason).toMatch(/HKLM|unknown|denied/i)
  })

  it('is safe only when both hives and every volume confirm recycling', () => {
    const calls: string[] = []
    const read: RegistryReader = (key, name) => {
      calls.push(key)
      if (name === 'NoRecycleFiles') return '0'
      if (name === 'NukeOnDelete') return '0'
      return { kind: 'missing' }
    }

    const result = detectPermanentDeleteRisk({
      platform: 'win32',
      readRegistry: read,
      listVolumeKeys: () => [VOLUME],
    })

    expect(result.status).toBe('safe')
    expect(calls).toContain(HKCU_POLICY)
    expect(calls).toContain(HKLM_POLICY)
  })

  it('keeps a known HKCU risk even if HKLM cannot be read', () => {
    const read: RegistryReader = (key, name) => {
      if (key === HKCU_POLICY && name === 'NoRecycleFiles') return '1'
      if (key === HKLM_POLICY) return { kind: 'error', reason: 'denied' }
      if (name === 'NukeOnDelete') return '0'
      return { kind: 'missing' }
    }

    expect(
      detectPermanentDeleteRisk({
        platform: 'win32',
        readRegistry: read,
        listVolumeKeys: () => [VOLUME],
      }).status,
    ).toBe('risky')
  })
})
