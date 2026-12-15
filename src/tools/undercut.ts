export interface UndercutInput {
  gap_to_rival_s: number;
  pit_loss_s: number;
  fresh_tyre_advantage_s: number;
  tyre_deg_per_lap_s: number;
  rival_tyre_age_laps: number;
  outlap_penalty_s: number;
  rival_response_laps: number;
  traffic_penalty_s: number;
}

export interface UndercutResult {
  undercut_margin_s: number;
  overcut_margin_s: number;
  recommendation: "UNDERCUT" | "OVERCUT" | "STAY_OUT";
  radio: string;
}

/**
 * Simple two-car model. Attacker is `gap_to_rival_s` behind the rival, both on similar-age tyres.
 * Undercut: attacker stops now; rival stays out `rival_response_laps` laps. Each lap the attacker gains
 * the fresh-tyre advantage plus the rival's accumulated degradation, minus out-lap and traffic penalties.
 * Overcut: attacker stays out the same number of laps; rival is on fresh tyres, so attacker bleeds
 * advantage each lap, but the rival's out-lap/traffic penalty may offset it. Pit loss is symmetric
 * (both cars stop once), so it cancels out of both margins. Positive margin = attacker ends up ahead.
 */
export function simulateUndercut(i: UndercutInput): UndercutResult {
  const k = Math.max(1, Math.round(i.rival_response_laps));
  let gain = 0;
  for (let n = 1; n <= k; n++) {
    gain += i.fresh_tyre_advantage_s + i.tyre_deg_per_lap_s * (i.rival_tyre_age_laps + n);
  }
  const undercut = gain - i.outlap_penalty_s - i.traffic_penalty_s - i.gap_to_rival_s;

  let loss = 0;
  for (let n = 1; n <= k; n++) {
    loss += i.fresh_tyre_advantage_s + i.tyre_deg_per_lap_s * (i.rival_tyre_age_laps + n);
  }
  const overcut = i.outlap_penalty_s + i.traffic_penalty_s - loss - i.gap_to_rival_s;

  const r2 = (x: number) => Math.round(x * 100) / 100;
  const u = r2(undercut);
  const o = r2(overcut);
  let recommendation: UndercutResult["recommendation"] = "STAY_OUT";
  if (u > 0.3 && u >= o) recommendation = "UNDERCUT";
  else if (o > 0.3) recommendation = "OVERCUT";

  const radio =
    recommendation === "UNDERCUT"
      ? `Box box, box box. Undercut is on: we project +${u.toFixed(1)}s over the rival after ${k} laps. Push on the out-lap.`
      : recommendation === "OVERCUT"
        ? `Stay out, stay out. Overcut looks good: +${o.toFixed(1)}s if we extend. Keep the tyres alive and hit your marks.`
        : `Stay out, no gain from either strategy (undercut ${u.toFixed(1)}s, overcut ${o.toFixed(1)}s). Hold position and keep reviewing.`;
  return { undercut_margin_s: u, overcut_margin_s: o, recommendation, radio };
}
