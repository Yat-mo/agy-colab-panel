/**
 * 解析运行中实例的精确实时费率 (CU/h)。
 *
 * Google Colab 未提供静态全规格价目表 API，也未按单台实例拆分费率；
 * 仅在 /tun/m/ccu-info 中返回当前账号所有活跃实例的实时总消耗速率 (consumptionRateHourly)。
 * 因此只有当该账号仅存在 1 台活跃实例（且 assignmentsCount 未超出 1）并拿到正数费率时，
 * 才可确认为该实例的准确实时费率；其余场景一律返回 null，不展示不准确的估算值。
 */
export function resolveLiveRuntimeRate({
  accountHourlyRate = null,
  sameAccountRuntimeCount = 0,
  assignmentsCount = null,
} = {}) {
  const liveRate = accountHourlyRate == null ? NaN : Number(accountHourlyRate);
  const assignCount = assignmentsCount == null ? null : Number(assignmentsCount);
  const singleActive =
    Number(sameAccountRuntimeCount) === 1 &&
    (assignCount == null || !Number.isFinite(assignCount) || assignCount <= 1);

  if (singleActive && Number.isFinite(liveRate) && liveRate > 0) {
    return {
      cuPerHour: liveRate,
      isLive: true,
    };
  }

  return {
    cuPerHour: null,
    isLive: false,
  };
}
