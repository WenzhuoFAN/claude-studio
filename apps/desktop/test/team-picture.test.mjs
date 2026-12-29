import test from "node:test";
import assert from "node:assert/strict";
import { LEAD, PORTRAIT, RING, teamPicture } from "../src/renderer/src/teamPicture.ts";

const team = (size, deputy) => ({ lead: "lead", deputy, members: Array.from({ length: size }, (_, i) => ({ id: "m" + i, role: "" })) });
const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const radius = (node) => PORTRAIT[node.post] / 2;
/** Points along a thread "M x y C x y x y x y". */
const along = (thread) => {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = thread.match(/-?[\d.]+/g).map(Number);
  return Array.from({ length: 41 }, (_, i) => {
    const t = i / 40, u = 1 - t;
    return { x: u ** 3 * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 * x3, y: u ** 3 * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t ** 3 * y3 };
  });
};

test("the deputy ranks between the lead and the members, wherever it is in the list", () => {
  assert.ok(PORTRAIT.lead - PORTRAIT.deputy >= 12 && PORTRAIT.deputy - PORTRAIT.member >= 12);
  for (let size = 1; size <= 9; size++) {
    const { nodes, more } = teamPicture(team(size, "m" + (size - 1)));
    const [deputy, ...others] = nodes;
    assert.deepEqual([deputy.id, deputy.post, deputy.threads.length], ["m" + (size - 1), "deputy", 2]);
    assert.ok(others.every((node) => node.post === "member" && node.threads.length === 1 && apart(node, LEAD) > apart(deputy, LEAD) - 1), "A member stands closer than the deputy of " + size);
    assert.deepEqual([others.map((node) => node.id), nodes.length + more], [team(size).members.map((m) => m.id).filter((id) => id !== deputy.id).slice(0, 5), size]);
  }
});

test("a group without a deputy shows equal members, also when the saved deputy is gone", () => {
  for (const deputy of [undefined, "gone", "lead"]) {
    const { nodes, more } = teamPicture(team(8, deputy));
    assert.deepEqual([nodes.length, more, new Set(nodes.map((node) => node.post)).size, nodes[0].post], [6, 2, 1, "member"]);
  }
});

test("no portrait covers another one, a thread or the edge", () => {
  for (const deputy of [undefined, "m0"])
    for (let size = 1; size <= 7; size++) {
      const { nodes, shift } = teamPicture(team(size, deputy));
      const name = (deputy ? "with" : "without") + " a deputy, " + size;
      nodes.forEach((a, i) => {
        assert.ok(a.x + shift - radius(a) >= 0 && a.x + shift + radius(a) <= 380 && a.y - radius(a) >= 0 && a.y + radius(a) <= 148, "Outside the picture, " + name);
        assert.ok(apart(a, LEAD) > radius(a) + PORTRAIT.lead / 2 + 4 * RING, "Too close to the lead, " + name);
        for (const b of nodes.slice(i + 1)) assert.ok(apart(a, b) > radius(a) + radius(b) + 2 * RING, "Portraits touch, " + name);
        if (a.post === "member")
          for (const b of nodes.filter((node) => node !== a)) assert.ok(along(a.threads[0]).every((point) => apart(point, b) > radius(b) + RING), "A thread runs under a portrait, " + name);
      });
    }
  // A single member and the lead share the middle.
  for (const deputy of [undefined, "m0"]) {
    const { nodes: [node], shift } = teamPicture(team(1, deputy));
    const edges = [LEAD.x - PORTRAIT.lead / 2, LEAD.x + PORTRAIT.lead / 2, node.x - radius(node), node.x + radius(node)];
    assert.equal((Math.min(...edges) + Math.max(...edges)) / 2 + shift, LEAD.x);
  }
});
