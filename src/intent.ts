import { center, hasDocumentText, toggleAt, unique, type Control } from './controls.js';
import type { Input } from './contract.js';
import { sameWindow } from './workflow.js';
import type { Observation } from './view.js';

/** A single, fully stated end condition. Evaluation never generates another action. */
export type Intent = { blocked: string } | {
  input?: Input; target?: Control;
  check: (after: Observation) => boolean | undefined;
  answer: string; proof: string;
};

const clean = (s: string) => s.trim().replace(/^(?:請幫我|請|幫我)\s*/u,'').replace(/[。！.!]$/u, '');
const sensitive = /付款|轉帳|刪除|寄送|傳送|發佈|發布|密碼|授權|購買|訂閱|隱私|權限|防護|安全|payment|purchase|password|send|submit|delete|publish|security|permission/i;

/** Hints choose an observation cost only. The complete grammar below authorizes the operation. */
export const queryHint = (goal: string) => /確認(?:目前)?文件|」是否(?:已)?(?:勾選|啟用)/u.test(goal);
export const toggleHint = (goal: string) => /(?:勾選|啟用|停用|打勾)/u.test(goal);
export const pageHint = (goal: string) => toggleHint(goal) || /捲動|滾動|重新整理|重新載入|刷新/u.test(goal);

export function localIntent(goal: string, before: Observation): Intent | undefined {
  const map = before.controls;
  if (!map || before.screen) return;
  const text = clean(goal);
  const test = /^確認(?:目前)?文件(?:中)?(?:是否)?包含「([^「」\p{C}]{1,256})」$/u.exec(text);
  if (test?.[1]?.trim() && hasDocumentText(map, test[1])) {
    const literal = test[1];
    return { check: f => sameWindow(before, f) && hasDocumentText(f.controls, literal),
      answer: '目前文件包含指定文字。', proof: '兩次讀取同一文件，均找到指定文字。' };
  }
  const verb = /^(勾選|取消勾選|啟用|停用|打勾|取消打勾)\s*(?:「([^「」\p{C}]{1,100})」(?:核取方塊|開關)?|([^「」，。；、\p{C}]{1,80}))$/u.exec(text);
  const ask = /^(?:確認|檢查)?「([^「」\p{C}]{1,100})」是否(?:已)?(?:勾選|啟用)[?？]?$/u.exec(text);
  const label = verb?.[2] ?? verb?.[3] ?? ask?.[1];
  if (label && !sensitive.test(label)) {
    if (map.items.filter(c=>c.label===label && c.toggle).length > 1) {
      return { blocked:'找到多個同名開關，請指定要操作的區域。' };
    }
    const target = unique(map, label);
    if (!target?.toggle || typeof target.selected !== 'boolean' || toggleAt(map, center(target.rect)) !== target) return;
    const wanted = ask ? target.selected : ['勾選', '啟用', '打勾'].includes(verb![1]!);
    const input = wanted === target.selected ? undefined : { kind: 'click' as const, at: center(target.rect), hold: [] };
    const status = target.role === 'CheckBox' ? (wanted ? '已勾選' : '未勾選') : (wanted ? '已啟用' : '已停用');
    return { input, target, check: f => {
      if (!sameWindow(before, f)) return;
      const item = unique(f.controls, label);
      if (!item?.toggle || item.role !== target.role || typeof item.selected !== 'boolean') return;
      return item.selected === wanted;
    }, answer: '「' + label + '」' + status + '。', proof: '已重新讀取同一控制項的狀態。' };
  }
  if (before.document !== undefined && /^(?:重新整理|重新載入|刷新)(?:目前)?(?:網頁|頁面)?$/u.test(text)) {
    return {
      input: { kind: 'key', chord: { key: 'r', hold: ['ctrl'] } },
      check: f => f.controls?.title === map.title && f.document !== undefined && f.document !== before.document,
      answer: '已重新載入目前頁面。', proof: '同一網址已載入新文件。',
    };
  }
  const scroll = /^(?:向|往)?(上|下)(?:捲動|滾動)(?:一頁)?$/u.exec(text);
  if (scroll && before.scroll) {
    const down = scroll[1] === '下';
    const y = before.scroll.y;
    const edge = down ? before.scroll.max <= y : y <= 0;
    return {
      input: edge ? undefined : { kind: 'scroll', at: [Math.floor(before.width/2),Math.floor(before.height/2)],
        direction: down ? 'down' : 'up', amount: Math.max(1, Math.min(50, Math.round(before.height * .8 / 100))) },
      check: f => !sameWindow(before,f) || !f.scroll ? undefined : edge ? f.scroll.y === y && (!down || f.scroll.max <= f.scroll.y) :
        down ? f.scroll.y > y : f.scroll.y < y,
      answer: edge ? (down ? '已在頁尾。' : '已在頁首。') : '已向' + scroll[1] + '捲動。',
      proof: '已核對同一頁面的捲動位置。',
    };
  }
}
