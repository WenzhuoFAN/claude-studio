import { randomUUID } from "node:crypto";
import type { ComputerAction, ComputerCaller, ComputerReply } from "../../../../packages/bridge/src/computerProtocol";

export interface DesktopScope {
  runId?: string;
  name: string;
  conversation: string;
  readOnly: boolean;
  leadId: string;
  turnReadOnly: boolean;
  permission: string;
}
export interface DesktopObservation {
  displayId: string;
  width: number;
  height: number;
  image: ComputerReply["image"];
  text: string;
  front: string;
  bounds: { x: number; y: number; width: number; height: number };
}
export interface DesktopDriver {
  observe(displayId?: string): Promise<DesktopObservation>;
  input(action: ComputerAction, observation: DesktopObservation): Promise<void>;
}

const rejected = (text: string): ComputerReply => ({ ok: false, text });
const turnKey = (caller: ComputerCaller) => `${caller.runId}/${caller.turnId}`;
const actorKey = (caller: ComputerCaller) => `${turnKey(caller)}/${caller.agentId}/${caller.taskId ?? "lead"}`;

/** Only the real running conversation can authorize desktop use. A desktop
 * lease belongs to an executing member, never a particular workgroup role. */
export class ComputerController {
  private grants = new Map<string, { caller: ComputerCaller; allowed: boolean }>();
  private owner?: { caller: ComputerCaller; at: number };
  private last?: { id: string; observation: DesktopObservation; at: number };
  private busy = false;

  private driver: DesktopDriver;
  private authorize: (caller: ComputerCaller) => DesktopScope | null;
  private approve: (scope: DesktopScope) => Promise<boolean>;

  constructor(driver: DesktopDriver, authorize: (caller: ComputerCaller) => DesktopScope | null,
    approve: (scope: DesktopScope) => Promise<boolean>) {
    this.driver = driver;
    this.authorize = authorize;
    this.approve = approve;
  }

  private release() { this.owner = undefined; this.last = undefined; }

  async run(caller: ComputerCaller, action: ComputerAction): Promise<ComputerReply> {
    const scope = this.authorize(caller);
    if (!scope) return rejected("本次对话或委派已经结束，桌面操作已停止。");
    if (this.busy) return rejected("另一项桌面操作正在执行，请稍后继续。");
    const owner = this.owner;
    if (owner && (!this.authorize(owner.caller) || Date.now() - owner.at > 120_000)) this.release();
    if (action.action === "release") {
      if (this.owner && actorKey(this.owner.caller) === actorKey(caller)) this.release();
      return { ok: true, text: "已释放本智能体的桌面控制。" };
    }
    if (scope.readOnly && action.action !== "observe") return rejected("当前为计划或只读任务，仅允许观察桌面。");
    if (this.owner && actorKey(this.owner.caller) !== actorKey(caller)) return rejected("另一位智能体正在使用桌面，请协调其释放控制后再操作。");
    this.busy = true;
    try {
      const key = turnKey(caller);
      let grant = this.grants.get(key);
      for (const [k, item] of this.grants) if (k !== key && !this.authorize(item.caller)) this.grants.delete(k);
      if (!grant) {
        const allowed = await this.approve(scope);
        grant = { caller: { ...caller, agentId: scope.leadId, taskId: undefined }, allowed };
        this.grants.set(key, grant);
      }
      if (!grant.allowed) return rejected("用户未授权本轮 Computer Use。可继续其他任务。");
      if (!this.authorize(caller)) return rejected("授权等待期间任务已经结束。");
      if (action.action === "observe") {
        this.last = undefined;
        const observation = await this.driver.observe(action.displayId);
        if (!this.authorize(caller)) { this.release(); return rejected("任务已结束，未返回桌面画面。"); }
        this.owner = { caller, at: Date.now() };
        const id = randomUUID();
        this.last = { id, observation, at: Date.now() };
        return { ok: true, text: `snapshotId=${id} · 屏幕 ${observation.displayId} · ${observation.width}×${observation.height}\n${observation.text}`, image: observation.image };
      }
      const last = this.last;
      if (!last || last.id !== action.snapshotId || Date.now() - last.at > 120_000)
        return rejected("请先 observe 获取当前屏幕及 snapshotId，再执行键鼠操作。");
      if (action.action === "click" && (!Number.isFinite(action.x) || !Number.isFinite(action.y) || action.x! < 0 || action.y! < 0 || action.x! >= last.observation.width || action.y! >= last.observation.height))
        return rejected("点击坐标超出本次截图范围。");
      if (action.action === "type" && !action.text) return rejected("请输入要输入的文本。");
      if (action.action === "key" && !/^(?:[a-z0-9]|enter|tab|esc(?:ape)?|space|backspace|delete|home|end|pageup|pagedown|left|right|up|down)$/i.test(action.key ?? ""))
        return rejected("不支持的按键名称。");
      if (action.action === "scroll" && !action.delta) return rejected("请提供非零的滚动行数。");
      this.last = undefined;
      const current = this.authorize(caller);
      if (!current || current.readOnly) return rejected("本轮权限已变化，操作未执行。");
      await this.driver.input(action, last.observation);
      this.owner = { caller, at: Date.now() };
      return { ok: true, text: "已发送桌面操作，请重新 observe 确认结果。" };
    } catch (error) {
      this.release();
      return rejected(error instanceof Error ? error.message.slice(0, 500) : "桌面操作失败。");
    } finally {
      this.busy = false;
    }
  }
}
