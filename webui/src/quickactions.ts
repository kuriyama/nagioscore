import type { CommentEntry } from './api';
import {
	acknowledgeHost,
	acknowledgeService,
	checkHostNow,
	checkHostServicesNow,
	checkServiceNow,
	type AcknowledgeOptions,
	type CommandResult,
} from './commands';
import { openModal } from './modal';

/**
 * Row-click selection + a fixed action bar for the Hosts/Services lists.
 *
 * Clicking a row (anywhere but a link) toggles it into the selection; while
 * anything is selected a bar is pinned to the bottom of the viewport with
 * the actions. Nothing is added to the table itself -- an earlier inline
 * "Ack"/"Downtime" link per row was pulled for changing the legacy layout
 * too much (kuriyama35), and a fixed bar doesn't reflow the table at all.
 *
 * Acks always go out sticky, without notifying contacts, comment "ok" --
 * the everyday "seen it, stop paging" case. "Ack 1d"/"Ack 7d" add an
 * expiry marker to the comment ("ok [until 2026-11-28T14:00+09:00]"),
 * which contrib/check_ack_expiry (run as a Nagios service check) acts on
 * by removing the ack once it passes. DELAY_*_NOTIFICATION was the obvious
 * alternative but its next_notification isn't kept in retention.dat, so any
 * daemon reload silently undoes it; an ack and its comment survive reloads,
 * and a sticky ack still ends by itself on recovery.
 *
 * Keyboard: j/k move a row cursor, x or Space toggles the cursor row
 * (Shift+X: the same as clicking its host cell, Services list only),
 * Enter/a = the default ack, r = Re-check, Esc clears the selection
 * (then the cursor). The cursor is kept by target, so it survives the
 * auto-refresh; if its row drops out (e.g. just acked out of Unhandled) it
 * moves to whatever row now sits at the same position.
 */

export type Target = { kind: 'host'; host: string } | { kind: 'service'; host: string; service: string };

export function hostTarget(host: string): Target {
	return { kind: 'host', host };
}

export function serviceTarget(host: string, service: string): Target {
	return { kind: 'service', host, service };
}

export function targetKey(t: Target): string {
	return t.kind === 'host' ? `h\u0000${t.host}` : `s\u0000${t.host}\u0000${t.service}`;
}

function targetLabel(t: Target): string {
	return t.kind === 'host' ? `${t.host} (host)` : `${t.host}/${t.service}`;
}

/** What the bar needs to know about a target from the view's current data. */
export interface TargetState {
	/** non-OK/non-UP: the only states nagios will accept an ack for */
	problem: boolean;
	acknowledged: boolean;
}

interface AckPreset {
	label: string;
	/** null = no expiry (stays until recovery) */
	days: number | null;
}

/** Tune freely -- the first entry is the default (Enter / "a"). */
export const ACK_PRESETS: AckPreset[] = [
	{ label: 'Ack 1d', days: 1 },
	{ label: 'Ack 7d', days: 7 },
	{ label: 'Ack ∞', days: null },
];

const DEFAULT_COMMENT = 'ok';

/** After a successful ack, show the row as acked this long while waiting
    for status.dat to catch up (status_update_interval, 10s by default). */
const PENDING_ACK_MS = 30_000;
/** Reload this long after submitting: one quick try, one past a default
    status_update_interval. */
const RELOAD_DELAYS_MS = [2_000, 12_000];

// --- expiry marker -------------------------------------------------------

function isoLocalMinutes(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	const offsetMin = -d.getTimezoneOffset();
	const sign = offsetMin >= 0 ? '+' : '-';
	const abs = Math.abs(offsetMin);
	return (
		`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
		`T${pad(d.getHours())}:${pad(d.getMinutes())}` +
		`${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
	);
}

function withExpiry(comment: string, days: number | null): string {
	if (days === null) return comment;
	const until = new Date(Date.now() + days * 86_400_000);
	return `${comment} [until ${isoLocalMinutes(until)}]`;
}

// Must accept everything contrib/check_ack_expiry's MARKER_RE does.
const MARKER_RE = /\[until (\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?\s*(Z|[+-]\d\d:?\d\d)?\]/g;

/** Epoch ms of the last [until ...] marker in an ack comment, or null. */
export function parseAckExpiry(comment: string): number | null {
	const matches = [...comment.matchAll(MARKER_RE)];
	if (matches.length === 0) return null;
	const [, y, mo, d, h, mi, s, tz] = matches[matches.length - 1];
	let iso = `${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}`;
	if (tz) {
		iso += tz === 'Z' ? 'Z' : `${tz.slice(0, 3)}:${tz.slice(-2)}`;
	}
	// Without an offset the script uses the *server's* local time; the
	// browser's is the best guess available here.
	const ms = new Date(iso).getTime();
	return isNaN(ms) ? null : ms;
}

/**
 * targetKey -> expiry (epoch ms, or null for "no expiry") from the newest
 * ack comment per object -- the same rule check_ack_expiry uses, so a
 * later re-ack without a marker reads as "no expiry" here too.
 */
export function buildAckExpiryMap(comments: CommentEntry[]): Map<string, number | null> {
	const newest = new Map<string, CommentEntry>();
	for (const c of comments) {
		if (c.entry_type !== 'acknowledgement') continue;
		const key =
			c.comment_type === 'host' ? targetKey(hostTarget(c.host_name)) : targetKey(serviceTarget(c.host_name, c.service_description ?? ''));
		const prev = newest.get(key);
		if (!prev || c.entry_time > prev.entry_time || (c.entry_time === prev.entry_time && c.comment_id > prev.comment_id)) {
			newest.set(key, c);
		}
	}
	const result = new Map<string, number | null>();
	for (const [key, c] of newest) {
		result.set(key, parseAckExpiry(c.comment_data));
	}
	return result;
}

/** Tooltip for the ack icon, e.g. "... acknowledged (until Nov 28 14:00)". */
export function ackIconTitle(base: string, expiry: number | null | undefined): string {
	if (expiry === undefined) return base;
	if (expiry === null) return `${base} (no expiry)`;
	const when = new Date(expiry).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	return expiry <= Date.now() ? `${base} (expired ${when}, removal pending)` : `${base} (until ${when})`;
}

// --- selection + bar -------------------------------------------------------

function isEditable(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** True when a click on a row should toggle selection rather than be left alone. */
export function isSelectionClick(ev: MouseEvent): boolean {
	if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return false;
	const el = ev.target instanceof Element ? ev.target : null;
	if (!el || el.closest('a, button, input, select, textarea')) return false;
	// Dragging to copy text out of a cell shouldn't also select the row.
	const sel = window.getSelection();
	return !sel || sel.isCollapsed;
}

export class QuickActions {
	readonly bar: HTMLElement;
	private readonly selected = new Map<string, Target>();
	private readonly pendingAck = new Map<string, { target: Target; until: number }>();
	private readonly timers = new Set<number>();
	private readonly summaryEl: HTMLElement;
	private readonly ackButtons: HTMLButtonElement[] = [];
	private readonly customAckButton: HTMLButtonElement;
	private readonly checkButton: HTMLButtonElement;
	private busy = false;
	private cursorKey: string | null = null;
	/** Row position of the cursor, for when its target leaves the list. */
	private cursorIndex = 0;
	private readonly rowTargets = new WeakMap<Element, Target>();

	/**
	 * @param stateOf the target's state in the view's current data (undefined
	 *   once it's no longer in the data, e.g. it dropped out of Unhandled)
	 * @param rerender redraw the table from current data (selection/pending
	 *   classes changed)
	 * @param reload refetch from the server
	 * @param setStatus the view's one-line status message
	 */
	constructor(
		private readonly stateOf: (t: Target) => TargetState | undefined,
		private readonly rerender: () => void,
		private readonly reload: () => void,
		private readonly setStatus: (msg: string) => void,
		/** Shift+X on the cursor row: the view's host-cell action, if any. */
		private readonly onHostKey?: (hostName: string) => void,
	) {
		this.bar = document.createElement('div');
		this.bar.className = 'qaBar';
		this.bar.hidden = true;

		this.summaryEl = document.createElement('span');
		this.summaryEl.className = 'qaSummary';
		this.bar.appendChild(this.summaryEl);

		const buttons = document.createElement('span');
		buttons.className = 'qaButtons';
		this.bar.appendChild(buttons);

		const button = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
			const b = document.createElement('button');
			b.type = 'button';
			b.textContent = label;
			b.title = title;
			b.addEventListener('click', onClick);
			buttons.appendChild(b);
			return b;
		};

		for (const [i, preset] of ACK_PRESETS.entries()) {
			const expiry = preset.days === null ? 'until it recovers' : `for ${preset.days} day(s), or until it recovers`;
			const key = i === 0 ? ' [Enter / a]' : '';
			const b = button(preset.label, `Acknowledge ${expiry}; no notification, comment "${DEFAULT_COMMENT}"${key}`, () =>
				void this.acknowledge(DEFAULT_COMMENT, preset.days, {}),
			);
			if (i === 0) b.classList.add('qaDefault');
			this.ackButtons.push(b);
		}
		this.checkButton = button('Re-check', 'Run the check now (a host also re-checks all its services) [r]', () => void this.checkNow());
		this.customAckButton = button('Ack…', 'Acknowledge with your own comment/options', () => void this.customAck());
		button('Clear', 'Clear the selection [Esc]', () => this.clear());

		document.body.appendChild(this.bar);
		document.addEventListener('keydown', this.onKeydown);
	}

	destroy(): void {
		document.removeEventListener('keydown', this.onKeydown);
		for (const t of this.timers) window.clearTimeout(t);
		this.bar.remove();
		document.body.classList.remove('qaActive');
	}

	isSelected(t: Target): boolean {
		return this.selected.has(targetKey(t));
	}

	/** Acked as far as the view should show it: either the data says so or
	    we just submitted one and status.dat hasn't caught up yet. */
	isPendingAck(t: Target): boolean {
		const pending = this.pendingAck.get(targetKey(t));
		return pending !== undefined && pending.until > Date.now();
	}

	/**
	 * Mark up a freshly built list row: selection/cursor classes, and a
	 * click handler that moves the cursor there. Call before adding the
	 * view's own click handler (which may rerender), so the cursor has
	 * already moved by then.
	 */
	decorate(row: HTMLTableRowElement, t: Target): void {
		const key = targetKey(t);
		this.rowTargets.set(row, t);
		row.dataset.qaKey = key;
		row.classList.add('qaRow');
		if (this.selected.has(key)) row.classList.add('qaSelected');
		if (key === this.cursorKey) row.classList.add('qaCursor');
		row.addEventListener('click', (ev) => {
			if (isSelectionClick(ev)) this.setCursor(row, false);
		});
	}

	/** Call after the view has (re)built its rows. */
	afterRender(): void {
		if (this.cursorKey === null) return;
		const rows = this.rows();
		const i = rows.findIndex((r) => r.dataset.qaKey === this.cursorKey);
		if (i >= 0) {
			this.cursorIndex = i;
		} else if (rows.length > 0) {
			this.setCursor(rows[Math.min(this.cursorIndex, rows.length - 1)], false);
		}
	}

	private rows(): HTMLTableRowElement[] {
		return Array.from(document.querySelectorAll<HTMLTableRowElement>('tr.qaRow'));
	}

	private setCursor(row: HTMLTableRowElement, scroll: boolean): void {
		document.querySelectorAll('tr.qaCursor').forEach((r) => r.classList.remove('qaCursor'));
		row.classList.add('qaCursor');
		this.cursorKey = row.dataset.qaKey ?? null;
		this.cursorIndex = Math.max(0, this.rows().indexOf(row));
		if (scroll) row.scrollIntoView({ block: 'nearest' });
	}

	private moveCursor(delta: number): void {
		const rows = this.rows();
		if (rows.length === 0) return;
		const i = rows.findIndex((r) => r.classList.contains('qaCursor'));
		const next = i < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + delta));
		this.setCursor(rows[next], true);
	}

	private cursorRow(): HTMLTableRowElement | null {
		return document.querySelector<HTMLTableRowElement>('tr.qaRow.qaCursor');
	}

	private clearCursor(): void {
		this.cursorKey = null;
		document.querySelectorAll('tr.qaCursor').forEach((r) => r.classList.remove('qaCursor'));
	}

	toggle(t: Target): void {
		const key = targetKey(t);
		if (this.selected.has(key)) this.selected.delete(key);
		else this.selected.set(key, t);
		this.changed();
	}

	/** Select all of `targets`, or deselect them all if they already are. */
	toggleAll(targets: Target[]): void {
		if (targets.length === 0) return;
		const allSelected = targets.every((t) => this.selected.has(targetKey(t)));
		for (const t of targets) {
			if (allSelected) this.selected.delete(targetKey(t));
			else this.selected.set(targetKey(t), t);
		}
		this.changed();
	}

	clear(): void {
		if (this.selected.size === 0) return;
		this.selected.clear();
		this.changed();
	}

	/** Call after every load(): drops targets gone from the data, and pending
	    acks the data has caught up with. Doesn't rerender (load() does). */
	sync(): void {
		for (const [key, t] of this.selected) {
			if (!this.stateOf(t)) this.selected.delete(key);
		}
		const now = Date.now();
		for (const [key, { target, until }] of this.pendingAck) {
			if (until <= now || this.stateOf(target)?.acknowledged !== false) this.pendingAck.delete(key);
		}
		this.updateBar();
	}

	private changed(): void {
		this.updateBar();
		this.rerender();
	}

	private ackable(): Target[] {
		return [...this.selected.values()].filter((t) => {
			const s = this.stateOf(t);
			return s && s.problem && !s.acknowledged && !this.isPendingAck(t);
		});
	}

	private updateBar(): void {
		const targets = [...this.selected.values()];
		const visible = targets.length > 0;
		this.bar.hidden = !visible;
		document.body.classList.toggle('qaActive', visible);
		if (!visible) return;

		const shown = targets.slice(0, 4).map(targetLabel).join(', ');
		const more = targets.length > 4 ? ` +${targets.length - 4} more` : '';
		this.summaryEl.textContent = `${targets.length} selected: ${shown}${more}`;
		this.summaryEl.title = targets.map(targetLabel).join('\n');

		const ackable = this.ackable().length;
		for (const b of [...this.ackButtons, this.customAckButton]) {
			b.disabled = this.busy || ackable === 0;
		}
		this.checkButton.disabled = this.busy;
		if (ackable === 0) {
			// nagios ignores an ack on an OK service / UP host without any
			// error, so don't offer one.
			this.summaryEl.textContent += ' (nothing here to acknowledge: OK/UP or already acknowledged)';
		} else if (ackable < targets.length) {
			this.summaryEl.textContent += ` (Ack applies to ${ackable})`;
		}
	}

	private readonly onKeydown = (ev: KeyboardEvent): void => {
		if (this.busy) return;
		if (document.querySelector('.modalOverlay')) return;
		if (ev.ctrlKey || ev.metaKey || ev.altKey || isEditable(ev.target)) return;
		// Enter/Space on a focused link/button keep their normal meaning.
		const onBody = !(ev.target instanceof HTMLElement) || ev.target === document.body;
		if (ev.key === 'j' || ev.key === 'k') {
			ev.preventDefault();
			this.moveCursor(ev.key === 'j' ? 1 : -1);
			return;
		}
		if (ev.key === 'x' || ev.key === 'X' || (ev.key === ' ' && onBody)) {
			const row = this.cursorRow();
			const t = row && this.rowTargets.get(row);
			if (!t) return;
			ev.preventDefault();
			if (ev.key === 'X') {
				if (this.onHostKey) this.onHostKey(t.host);
			} else {
				this.toggle(t);
			}
			return;
		}
		if (ev.key === 'Escape' && this.selected.size === 0) {
			this.clearCursor();
			return;
		}
		if (this.selected.size === 0) return;
		if (ev.key === 'Escape') {
			this.clear();
		} else if (ev.key === 'a' || (ev.key === 'Enter' && onBody)) {
			if (this.ackable().length === 0) return;
			ev.preventDefault();
			void this.acknowledge(DEFAULT_COMMENT, ACK_PRESETS[0].days, {});
		} else if (ev.key === 'r') {
			ev.preventDefault();
			void this.checkNow();
		}
	};

	private async customAck(): Promise<void> {
		const targets = this.ackable();
		if (targets.length === 0) return;
		const subject = targets.length === 1 ? targetLabel(targets[0]) : `${targets.length} selected`;
		const values = await openModal(
			`Acknowledge: ${subject}`,
			[
				{ name: 'comment', label: 'Comment', type: 'text', defaultValue: DEFAULT_COMMENT, required: true },
				{
					name: 'expiry',
					label: 'Expires',
					type: 'select',
					defaultValue: '0',
					options: ACK_PRESETS.map((p, i) => ({
						value: String(i),
						label: p.days === null ? 'Never (until it recovers)' : `After ${p.days} day(s), or when it recovers`,
					})),
				},
				{ name: 'sticky', label: 'Sticky (stay acknowledged until fully recovered)', type: 'checkbox', checked: true },
				{ name: 'notify', label: 'Notify contacts', type: 'checkbox', checked: false },
				{ name: 'persistent', label: 'Persistent comment', type: 'checkbox', checked: false },
			],
			'Acknowledge',
		);
		if (!values || !values.comment?.trim()) return;
		const preset = ACK_PRESETS[Number(values.expiry)] ?? ACK_PRESETS[0];
		await this.acknowledge(values.comment.trim(), preset.days, {
			sticky: 'sticky' in values,
			notify: 'notify' in values,
			persistent: 'persistent' in values,
		});
	}

	private async acknowledge(comment: string, days: number | null, overrides: Partial<AcknowledgeOptions>): Promise<void> {
		const targets = this.ackable();
		if (targets.length === 0) return;
		const opts: AcknowledgeOptions = {
			sticky: true,
			notify: false,
			persistent: false,
			...overrides,
			comment: withExpiry(comment, days),
		};
		await this.run(targets, 'Acknowledged', (t) =>
			t.kind === 'host' ? [acknowledgeHost(t.host, opts)] : [acknowledgeService(t.host, t.service, opts)],
			(t) => this.pendingAck.set(targetKey(t), { target: t, until: Date.now() + PENDING_ACK_MS }),
		);
	}

	private async checkNow(): Promise<void> {
		const targets = [...this.selected.values()];
		await this.run(targets, 'Check scheduled for', (t) =>
			t.kind === 'host' ? [checkHostNow(t.host), checkHostServicesNow(t.host)] : [checkServiceNow(t.host, t.service)],
		);
	}

	/**
	 * Submit one target at a time (cmd.cgi takes one object per request).
	 * Targets that went through leave the selection; failed ones stay
	 * selected so the same action can simply be retried.
	 */
	private async run(
		targets: Target[],
		verb: string,
		submit: (t: Target) => Promise<CommandResult>[],
		onSuccess?: (t: Target) => void,
	): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.updateBar();
		const failures: string[] = [];
		let done = 0;
		try {
			for (const t of targets) {
				this.setStatus(`${verb} ${done}/${targets.length}...`);
				let results: CommandResult[];
				try {
					results = await Promise.all(submit(t));
				} catch (err) {
					results = [{ ok: false, message: err instanceof Error ? err.message : String(err) }];
				}
				const failed = results.find((r) => !r.ok);
				if (failed) {
					failures.push(`${targetLabel(t)}: ${failed.message}`);
				} else {
					done++;
					onSuccess?.(t);
					this.selected.delete(targetKey(t));
				}
			}
		} finally {
			this.busy = false;
		}

		const names = done > 0 ? `${verb} ${done} of ${targets.length}.` : '';
		this.setStatus(failures.length === 0 ? names : `${names} Failed: ${failures.join('; ')}`.trim());
		this.changed();
		if (done > 0) {
			for (const delay of RELOAD_DELAYS_MS) {
				const id = window.setTimeout(() => {
					this.timers.delete(id);
					this.reload();
				}, delay);
				this.timers.add(id);
			}
		}
	}
}
