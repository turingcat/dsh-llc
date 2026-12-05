// pricingLabel/speedTone 纯函数测试：四种计费形态的文案格式化（含尾零
// 处理）与三档速度的徽章色调映射。
// @author logic
// @date 2026-11-06
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { ComponentProps } from 'react'
import { ModelSelect } from '../src/client/ModelSelect.tsx'
import { en, zh } from '../src/client/locales.ts'
import { pricingLabel, speedTone } from '../src/client/pricing.ts'

// 与 model-select.client.spec.tsx 相同的 stub：包字典 → key。
const t: ComponentProps<typeof ModelSelect>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

describe('pricingLabel', () => {
  it('formats per-million pricing with trailing zeros trimmed', () => {
    expect(pricingLabel(t, { kind: 'perMillion', inputCnyPerMillion: 2, outputCnyPerMillion: 8 }))
      .toBe('¥2 / ¥8 每百万')
    expect(pricingLabel(t, { kind: 'perMillion', inputCnyPerMillion: 2.4, outputCnyPerMillion: 9.6 }))
      .toBe('¥2.4 / ¥9.6 每百万')
    expect(pricingLabel(t, { kind: 'perMillion', inputCnyPerMillion: 2.5, outputCnyPerMillion: 10 }))
      .toBe('¥2.5 / ¥10 每百万')
  })

  it('formats per-call, free, and dynamic pricing without numbers where none apply', () => {
    expect(pricingLabel(t, { kind: 'perCall', callCny: 0.5 })).toBe('¥0.5/次')
    expect(pricingLabel(t, { kind: 'free' })).toBe('免费')
    expect(pricingLabel(t, { kind: 'dynamic' })).toBe('阶梯计费')
  })

  it('falls back to zero pricing when a numeric field is absent', () => {
    // `?? 0` 回退分支：目录携带的 kind 缺少数值字段时按 0 展示而不是 NaN。
    expect(pricingLabel(t, { kind: 'perMillion' })).toBe('¥0 / ¥0 每百万')
    expect(pricingLabel(t, { kind: 'perCall' })).toBe('¥0/次')
  })

  it('renders the English dictionary for the en locale', () => {
    const tEn: typeof t = (key, params) => {
      const template = (en as Record<string, string>)[key] ?? key
      return params === undefined
        ? template
        : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
    }
    expect(pricingLabel(tEn, { kind: 'perMillion', inputCnyPerMillion: 2, outputCnyPerMillion: 8 }))
      .toBe('¥2 / ¥8 per 1M')
    expect(pricingLabel(tEn, { kind: 'perCall', callCny: 0.5 })).toBe('¥0.5 per call')
  })
})

describe('speedTone', () => {
  it('maps the three tiers to distinct badge tones', () => {
    expect(speedTone(1)).toBe('warning')
    expect(speedTone(2)).toBe('info')
    expect(speedTone(3)).toBe('success')
  })
})
