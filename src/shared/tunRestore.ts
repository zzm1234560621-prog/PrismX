/**
 * Launch-time TUN restore policy.
 *
 * `tunSettings.enabled` mirrors the switch the user last flipped; it has always
 * been persisted, but nothing read it back at boot, so every launch came up with
 * the tunnel off and the user had to click "开启软件分流" again after each deploy.
 *
 * The rule is "remember, never invent": only restore a state the user actually
 * left on, only when they did not disable the behaviour, and only when there is
 * something to route through. Kept as a pure function so the semantics are
 * covered by unit tests instead of by a manual launch.
 */
export type TunRestoreDecision =
  | 'restore'
  | 'never-enabled'
  | 'disabled-by-setting'
  | 'already-running'
  | 'no-nodes';

export function decideTunRestoreOnLaunch(input: {
  enabled: boolean;
  restoreOnLaunch?: boolean;
  tunRunning: boolean;
  nodeCount: number;
}): TunRestoreDecision {
  if (!input.enabled) return 'never-enabled';
  if (input.restoreOnLaunch === false) return 'disabled-by-setting';
  if (input.tunRunning) return 'already-running';
  if (input.nodeCount <= 0) return 'no-nodes';
  return 'restore';
}
