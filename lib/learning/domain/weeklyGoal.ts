// 週の目標の進捗の比（product-learn-09）。goal はダッシュボードの goal_episodes（number）。
export function progress(listened: number, goal: number): number {
  return Math.min(listened / goal, 1)
}

// 週ごとの履歴の比。goal が 0 の記録でも表示できる数値にするため分母の下限を 1 にする。
// progress とは goal が 0 のときの値が違い、揃えない（web-dec-231）。
export function historyProgress(completed: number, goal: number): number {
  return Math.min(completed / Math.max(goal, 1), 1)
}
