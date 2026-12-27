import type { WorkGroup } from "../../shared/types";

/** The team on the page of a new conversation, 380 × 148: how wide each portrait is, and the ring around it that threads keep clear of. */
export const PORTRAIT = { lead: 62, deputy: 46, member: 34 };
export const RING = 5;
export const LEAD = { x: 190, y: 74 };

export interface TeamNode {
  id: string;
  post: "deputy" | "member";
  x: number;
  y: number;
  threads: string[];
}

const MOST = 6;
/** Where members stand from the lead, for one, two or three of them on a side. */
const SIDE = [[], [[150, 0]], [[122, -36], [146, 37]], [[100, -49], [162, -1], [104, 49]]];
/** The deputy stands right next to the lead. Two members fit behind it, above and below. */
const DEPUTY = 110;
const BEHIND = [[164, -48], [156, 48]];

/** The lead in the middle and a thread to every member. The deputy is larger and closer, and its thread is woven from two strands. */
export function teamPicture(group: Pick<WorkGroup, "lead" | "deputy" | "members">) {
  const { x: cx, y: cy } = LEAD;
  const ids = group.members.map((m) => m.id).filter((id) => id !== group.lead);
  const deputy = ids.find((id) => id === group.deputy);
  const others = ids.filter((id) => id !== deputy).slice(0, deputy ? MOST - 1 : MOST);
  const nodes: TeamNode[] = [];
  if (deputy) {
    const start = cx + PORTRAIT.lead / 2 + RING;
    const turn = (cx + DEPUTY - PORTRAIT.deputy / 2 - RING - start) / 3;
    const strand = (swing: number) => `M${start} ${cy}q${turn / 2} ${swing} ${turn} 0t${turn} 0t${turn} 0`;
    nodes.push({ id: deputy, post: "deputy", x: cx + DEPUTY, y: cy, threads: [strand(-9), strand(9)] });
  }
  const right = !deputy ? Math.floor(others.length / 2) : others.length > 3 ? 2 : 0;
  const left = others.length - right;
  others.forEach((id, i) => {
    const [dx, dy] = i < left ? SIDE[left][i] : (deputy ? BEHIND : SIDE[right])[i - left];
    const x = i < left ? cx - dx : cx + dx;
    const y = i < left || deputy ? cy + dy : cy - dy;
    const middle = (cx + x) / 2;
    // A thread that passes the deputy leaves the lead steeply. The others swing over to their row on the way.
    const bend = deputy && i >= left ? `${cx + 34} ${cy + dy * 0.92} ${cx + 70} ${y}` : `${middle} ${cy} ${middle} ${y}`;
    nodes.push({ id, post: "member", x, y, threads: [`M${cx} ${cy}C${bend} ${x} ${y}`] });
  });
  let shift = 0;
  if (nodes.length === 1) {
    // One member alone: the two portraits share the middle.
    const [{ x, post }] = nodes;
    shift = (Math.abs(x - cx) + (PORTRAIT[post] - PORTRAIT.lead) / 2) / (x < cx ? 2 : -2);
  }
  return { nodes, more: ids.length - nodes.length, shift };
}
