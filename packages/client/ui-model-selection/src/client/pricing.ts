/**
 * 模型条目商业元数据的展示换算：把目录携带的计价事实与速度档位转成
 * 可渲染的文案与徽章色调。数值已在 Host 侧（account 插件的
 * pricing-facts）换算完毕，这里只做数字格式化与 locale 模板套用，
 * 语言切换即时生效。
 *
 * @module ui-model-selection/pricing
 */

import type { TagTone } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ModelCatalogModel } from '@deepseek-ai/dsh-api-settings-controller/types'

/**
 * 去掉浮点尾零的价格数字格式化（`2` → `2`、`2.40` → `2.4`）。
 * @param value - 已换算的人民币数值。
 * @returns 最多两位小数的展示字符串。
 * @author logic
 * @date 2026-11-06
 */
function formatCny(value: number): string {
  return String(Number(value.toFixed(2)))
}

/**
 * 计价事实 → 价格文案。四种形态：按量（输入/输出并列）、按次、免费、
 * 动态阶梯计费（无法静态报价，展示占位词）。
 * @param t - locale 注入的翻译函数。
 * @param pricing - 目录携带的计价事实。
 * @returns 渲染在条目 meta 行的价格文案。
 * @author logic
 * @date 2026-11-06
 */
export function pricingLabel(
  t: PropsLocale<'model'>['t'],
  pricing: NonNullable<ModelCatalogModel['pricing']>,
): string {
  switch (pricing.kind) {
    case 'perMillion':
      return t('price.perMillion', {
        input: formatCny(pricing.inputCnyPerMillion ?? 0),
        output: formatCny(pricing.outputCnyPerMillion ?? 0),
      })
    case 'perCall':
      return t('price.perCall', { price: formatCny(pricing.callCny ?? 0) })
    case 'free':
      return t('price.free')
    default:
      return t('price.dynamic')
  }
}

/**
 * 速度档位 → 徽章色调：快=success（绿）、中=info（蓝）、慢=warning（琥珀）。
 * @param tier - 目录携带的速度档位。
 * @returns Tag 色调。
 * @author logic
 * @date 2026-11-06
 */
export function speedTone(tier: NonNullable<ModelCatalogModel['speedTier']>): TagTone {
  if (tier === 3) return 'success'
  if (tier === 2) return 'info'
  return 'warning'
}
