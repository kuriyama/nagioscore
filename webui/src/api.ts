/**
 * Thin typed client for the existing statusjson.cgi/objectjson.cgi JSON API.
 * Response envelope shape confirmed against cgi/jsonutils.c, cgi/objectjson.c,
 * cgi/statusjson.c (see include/jsonutils.h for the RESULT_* codes).
 */

const RESULT_SUCCESS = 0;

declare global {
	interface Window {
		NAGIOS_CGI_URL?: string;
	}
}

interface NagiosResult {
	query_time: number;
	/**
	 * statusjson.cgi: status.dat's mtime (cgi/statusjson.c stat()s it).
	 * archivejson.cgi sends the newest log file's mtime under the same
	 * name, which can rightly be old on a quiet day -- not used here.
	 */
	last_data_update?: number;
	user: string;
	type_code: number;
	type_text: string;
	message: string;
}

interface NagiosResponse<T> {
	format_version: number;
	result: NagiosResult;
	data: T;
}

export function cgiUrl(cgiName: string): string {
	const base = window.NAGIOS_CGI_URL ?? '';
	return `${base}/${cgiName}`;
}

interface FetchResult<T> {
	data: T;
	queryTime: number;
}

/**
 * cgi/jsonutils.c's json_time_t() (used for every time_t-typed field --
 * query_time, last_check, next_check, last_state_change, entry_time,
 * start_time, end_time, timestamp, ...) renders the value as the raw
 * epoch-seconds integer with a literal "000" string suffix appended,
 * i.e. milliseconds, UNLESS the request passes dateformat=<strftime
 * format>:
 *   snprintf(buf, ..., "%llu%s", (unsigned long long)value,
 *            ((unsigned long long)value > 0 ? "000" : ""));
 * None of this file's fetch functions pass dateformat, so every such
 * field comes back in milliseconds while the rest of this codebase
 * (format.ts's formatTimestamp/formatDuration, sort comparators, ...)
 * assumes epoch seconds throughout. Rather than requiring every call
 * site to know which fields need /1000, this JSON.parse reviver fixes
 * every time_t-named field back to seconds at the one place the JSON
 * is parsed. Confirmed against a real install (values like "Last
 * check" and the "Last updated" header rendering as year 58xxx dates --
 * exactly what double-scaling an already-correct epoch value by 1000
 * again would produce).
 */
const TIME_T_FIELD_NAMES = new Set([
	'query_time',
	'program_start',
	'last_data_update',
	'last_update',
	'last_check',
	'next_check',
	'last_state_change',
	'last_hard_state_change',
	'last_time_up',
	'last_time_down',
	'last_time_unreachable',
	'last_time_ok',
	'last_time_warning',
	'last_time_unknown',
	'last_time_critical',
	'last_notification',
	'next_notification',
	'entry_time',
	'expire_time',
	'start_time',
	'flex_downtime_start',
	'end_time',
	'last_command_check',
	'last_log_rotation',
	'timestamp',
	'starttime',
	'endtime',
]);

function reviveTimeT(key: string, value: unknown): unknown {
	if (typeof value === 'number' && TIME_T_FIELD_NAMES.has(key)) {
		return Math.floor(value / 1000);
	}
	return value;
}

// Every successful JSON response carries the authenticated username in
// result.user; cache the most recent one instead of making a dedicated
// request just to find out who's logged in (used by commands.ts to
// pre-fill the acknowledge/downtime comment author field).
let lastKnownUser: string | null = null;

export function getCurrentUser(): string | null {
	return lastKnownUser;
}

async function fetchJsonWithResult<T>(cgiName: string, params: Record<string, string>): Promise<FetchResult<T>> {
	const url = new URL(cgiUrl(cgiName), window.location.href);
	for (const [key, value] of Object.entries(params)) {
		url.searchParams.set(key, value);
	}
	const res = await fetch(url.toString(), { credentials: 'same-origin' });
	if (!res.ok) {
		throw new Error(`${cgiName} request failed: HTTP ${res.status}`);
	}
	const body = JSON.parse(await res.text(), reviveTimeT) as NagiosResponse<T>;
	if (body.result.user) {
		lastKnownUser = body.result.user;
	}
	if (body.result.type_code !== RESULT_SUCCESS) {
		throw new Error(`${cgiName} error: ${body.result.message || body.result.type_text}`);
	}
	if (cgiName === 'statusjson.cgi' && body.result.last_data_update) {
		lastStatusData = {
			queryTime: body.result.query_time,
			lastDataUpdate: body.result.last_data_update,
			receivedAt: Date.now(),
		};
	}
	return { data: body.data, queryTime: body.result.query_time };
}

/**
 * When the Nagios daemon last wrote status.dat, as of the latest
 * statusjson.cgi response. The CGIs only ever read status.dat and never
 * talk to the daemon, so when the daemon dies (e.g. OOM-killed: no
 * cleanup, the file stays behind) every page keeps rendering its last
 * contents as if current -- query_time and nagios_pid included. Its
 * mtime, which statusjson.cgi already returns as result.last_data_update,
 * is what tells the two apart: a running daemon rewrites the file every
 * status_update_interval (10s in the sample nagios.cfg, 60s by default).
 */
export interface StatusDataStamp {
	/** Both server-clock epoch seconds, so their difference is skew-free. */
	queryTime: number;
	lastDataUpdate: number;
	/** Browser Date.now() when the response arrived. */
	receivedAt: number;
}

let lastStatusData: StatusDataStamp | null = null;

export function getStatusDataStamp(): StatusDataStamp | null {
	return lastStatusData;
}

/**
 * status.dat older than this means the daemon has most likely stopped.
 * Three times the default status_update_interval (60s), so a
 * default-configured or briefly busy daemon doesn't trip it.
 */
export const STATUS_DATA_STALE_SECONDS = 180;

/** Seconds since the daemon last wrote status.dat, as of now. */
export function statusDataAgeSeconds(stamp: StatusDataStamp): number {
	return stamp.queryTime - stamp.lastDataUpdate + (Date.now() - stamp.receivedAt) / 1000;
}

async function fetchJson<T>(cgiName: string, params: Record<string, string>): Promise<T> {
	return (await fetchJsonWithResult<T>(cgiName, params)).data;
}

/** objectjson.cgi?query=hostlist (no `details` param -> plain array of host names) */
interface HostListData {
	hostlist: string[];
}

export async function fetchHostNames(): Promise<string[]> {
	const data = await fetchJson<HostListData>('objectjson.cgi', { query: 'hostlist' });
	return data.hostlist ?? [];
}

export interface ServiceEntry {
	hostName: string;
	description: string;
}

/** objectjson.cgi?query=servicelist (no `details` param -> { hostName: [description, ...] }) */
interface ServiceListData {
	servicelist: Record<string, string[]>;
}

export async function fetchServices(): Promise<ServiceEntry[]> {
	const data = await fetchJson<ServiceListData>('objectjson.cgi', { query: 'servicelist' });
	const out: ServiceEntry[] = [];
	for (const [hostName, descriptions] of Object.entries(data.servicelist ?? {})) {
		for (const description of descriptions) {
			out.push({ hostName, description });
		}
	}
	return out;
}

/**
 * statusjson.cgi?query=programstatus (json_status_program in
 * cgi/statusjson.c). Most of json_status_program's fields are emitted
 * unconditionally; the rest of that function's stats (per-check-type
 * min/max/avg latency etc., under a separate `#if 0` block in the C source
 * -- genuinely disabled, not a gap in this port) aren't modeled here.
 */
export interface ProgramStatus {
	nagios_pid: number;
	daemon_mode: boolean;
	version?: string;
	program_start?: number;
	last_log_rotation?: number;
	enable_notifications?: boolean;
	execute_service_checks?: boolean;
	accept_passive_service_checks?: boolean;
	execute_host_checks?: boolean;
	accept_passive_host_checks?: boolean;
	enable_event_handlers?: boolean;
	obsess_over_services?: boolean;
	obsess_over_hosts?: boolean;
	check_service_freshness?: boolean;
	check_host_freshness?: boolean;
	enable_flap_detection?: boolean;
	process_performance_data?: boolean;
}

interface ProgramStatusData {
	programstatus: ProgramStatus;
}

export async function fetchProgramStatus(): Promise<ProgramStatus | null> {
	try {
		const data = await fetchJson<ProgramStatusData>('statusjson.cgi', { query: 'programstatus' });
		return data.programstatus ?? null;
	} catch {
		return null;
	}
}

/** statusjson.cgi's host state enum (not "current_state" -- confirmed via cgi/statusjson.c). */
export type HostStatusValue = 'up' | 'down' | 'unreachable' | 'pending';

/** cgi/jsonutils.c's svm_host_check_types/svm_service_check_types -- shared
    by hosts.ts/services.ts and schedulingqueue.ts. */
export type CheckType = 'active' | 'passive';

export interface HostStatusDetails {
	status: HostStatusValue;
	plugin_output: string;
	last_check: number;
	last_state_change: number;
	notifications_enabled: boolean;
	checks_enabled: boolean;
	accept_passive_checks: boolean;
	is_flapping: boolean;
	scheduled_downtime_depth: number;
	problem_has_been_acknowledged: boolean;
	/** Used by schedulingqueue.ts; details=true already includes these on
	    every hostlist/servicelist response, no extra query param needed. */
	next_check: number;
	should_be_scheduled: boolean;
	check_type: CheckType;
}

/**
 * statusjson.cgi's `fields=` (cgi/statusjson.c, sharing cgi/jsonutils.c's
 * field_filter with objectjson.cgi): without it, details=true returns ~40
 * fields per host/service -- long_plugin_output, perf_data, every
 * last_time_* timestamp, latency, etc. -- none of which the webui reads.
 * Each spec below is typed Record<keyof T, true>, so adding a field to (or
 * removing one from) the matching interface without updating its spec is a
 * compile error rather than a field that silently comes back undefined.
 */
function fieldsParam(spec: Record<string, true>): string {
	return Object.keys(spec).join(' ');
}

const HOST_STATUS_FIELDS: Record<keyof HostStatusDetails, true> = {
	status: true,
	plugin_output: true,
	last_check: true,
	last_state_change: true,
	notifications_enabled: true,
	checks_enabled: true,
	accept_passive_checks: true,
	is_flapping: true,
	scheduled_downtime_depth: true,
	problem_has_been_acknowledged: true,
	next_check: true,
	should_be_scheduled: true,
	check_type: true,
};

interface HostStatusListData {
	hostlist: Record<string, HostStatusDetails>;
	totals?: StatusTotalsData;
}

export interface HostStatusResult {
	queryTime: number;
	hosts: Record<string, HostStatusDetails>;
	/** Only when requested via ListScope.totals. */
	totals: StatusTotals | null;
}

/**
 * formatoptions=enumerate is required here, not optional: cgi/jsonutils.c's
 * json_enumeration() (which "status" goes through) returns the raw integer
 * value, not the "up"/"down"/etc string HostStatusValue assumes, unless
 * this flag is set -- the server's own format_options default is 0 (see
 * cgi/statusjson.c's cgi_data->format_options = 0). Confirmed by
 * reproducing this exact gap against a mock server that mirrors the real
 * default-vs-enumerate behavior: without this parameter, "status" comes
 * back numeric, STATUS_LABEL/STATUS_CLASS lookups in hosts.ts silently miss
 * (blank status column, no color coding), and the "Unhandled Problems"
 * filter (which compares status.status to string literals) never matches
 * anything. This was missing here (though correctly present on every fetch
 * function added later, e.g. fetchComments/fetchStateChangeList) until
 * this fix.
 */
/**
 * hoststatus=/hostprops= mirror cgi/status.c's hoststatustypes=/hostprops=
 * bitmask filters (see include/cgiutils.h's HOST_* property bits and
 * cgi/jsonutils.c's svm_host_props), applied server-side by
 * cgi/statusjson.c's json_status_hostlist()/passes_host_properties_filter()
 * so a "Problems"/"Unhandled Problems" fetch only transfers the handful of
 * hosts that actually match instead of every host on the install --
 * reported from a real large-scale install as ~5MB for a query that (once
 * filtered) usually returns a few hundred bytes.
 */
function hostFilterParams(filter: ProblemFilterMode): Record<string, string> {
	if (filter === 'problems') {
		return { hoststatus: 'down unreachable' };
	}
	if (filter === 'unhandled') {
		return { hoststatus: 'down unreachable', hostprops: 'no_scheduled_downtime unacknowledged checks_enabled' };
	}
	return {};
}

/**
 * `filter` narrows the request server-side (see hostFilterParams) -- pass
 * 'all' (the default) when the full host list is genuinely needed (e.g.
 * schedulingqueue.ts; services.ts's cross-reference uses the lighter
 * fetchHostFlagStatus below).
 */
export async function fetchHostStatusDetails(filter: ProblemFilterMode = 'all', scope: ListScope = {}): Promise<HostStatusResult> {
	const { data, queryTime } = await fetchJsonWithResult<HostStatusListData>('statusjson.cgi', {
		query: 'hostlist',
		details: 'true',
		formatoptions: 'enumerate',
		fields: fieldsParam(HOST_STATUS_FIELDS),
		...hostFilterParams(filter),
		...listScopeParams(scope),
	});
	return { queryTime, hosts: data.hostlist ?? {}, totals: toStatusTotals(data.totals) };
}

/**
 * The subset of a host's status services.ts reads for its Host column
 * (state color + ack/notification/check/flapping/downtime icons) and its
 * "Unhandled" host-state cross-check. That page needs every host on every
 * refresh, so it asks for just these instead of HOST_STATUS_FIELDS --
 * notably skipping plugin_output, the largest remaining field.
 */
export type HostFlagStatus = Pick<
	HostStatusDetails,
	| 'status'
	| 'problem_has_been_acknowledged'
	| 'notifications_enabled'
	| 'checks_enabled'
	| 'accept_passive_checks'
	| 'is_flapping'
	| 'scheduled_downtime_depth'
>;

const HOST_FLAG_FIELDS: Record<keyof HostFlagStatus, true> = {
	status: true,
	problem_has_been_acknowledged: true,
	notifications_enabled: true,
	checks_enabled: true,
	accept_passive_checks: true,
	is_flapping: true,
	scheduled_downtime_depth: true,
};

export async function fetchHostFlagStatus(): Promise<Record<string, HostFlagStatus>> {
	const data = await fetchJson<{ hostlist: Record<string, HostFlagStatus> }>('statusjson.cgi', {
		query: 'hostlist',
		details: 'true',
		formatoptions: 'enumerate',
		fields: fieldsParam(HOST_FLAG_FIELDS),
	});
	return data.hostlist ?? {};
}

/**
 * What schedulingqueue.ts reads for each host and service: just enough to
 * list "next check due" across everything, instead of HOST_STATUS_FIELDS/
 * SERVICE_STATUS_FIELDS (it needs every host and every service, every
 * refresh, so the per-record size matters as much as on services.ts).
 */
export type ScheduledCheckStatus = Pick<HostStatusDetails, 'should_be_scheduled' | 'last_check' | 'next_check' | 'check_type' | 'checks_enabled'>;

const SCHEDULED_CHECK_FIELDS: Record<keyof ScheduledCheckStatus, true> = {
	should_be_scheduled: true,
	last_check: true,
	next_check: true,
	check_type: true,
	checks_enabled: true,
};

export interface ScheduledChecksResult {
	queryTime: number;
	hosts: Record<string, ScheduledCheckStatus>;
	/** { hostName: { serviceDescription: status } } */
	services: Record<string, Record<string, ScheduledCheckStatus>>;
}

export async function fetchScheduledChecks(): Promise<ScheduledChecksResult> {
	const params = { details: 'true', formatoptions: 'enumerate', fields: fieldsParam(SCHEDULED_CHECK_FIELDS) };
	const [h, sv] = await Promise.all([
		fetchJsonWithResult<{ hostlist: Record<string, ScheduledCheckStatus> }>('statusjson.cgi', { query: 'hostlist', ...params }),
		fetchJsonWithResult<{ servicelist: Record<string, Record<string, ScheduledCheckStatus>> }>('statusjson.cgi', { query: 'servicelist', ...params }),
	]);
	return { queryTime: Math.max(h.queryTime, sv.queryTime), hosts: h.data.hostlist ?? {}, services: sv.data.servicelist ?? {} };
}

export interface HostObjectDetails {
	address?: string;
	notes_url?: string;
	action_url?: string;
	icon_image?: string;
}

interface HostObjectListData {
	hostlist: Record<string, HostObjectDetails>;
}

/**
 * objectjson.cgi's hostlist/servicelist "details=true" dump every field the
 * object model has (~50-80 per record, e.g. check_command, notification
 * options, flap/stalk thresholds...) whether or not the caller reads them.
 * On a large install this made "objectjson.cgi?query=servicelist&details=
 * true" alone take several seconds server-side and ~300MB of response for
 * ~80 fields x 200,000 services, when the webui only ever reads the four
 * fields below. `fields=` (cgi/objectjson.c's field_wanted()) restricts
 * the CGI to building just those, cutting both the server-side
 * construction cost (skips the percent-escaping/sub-array work for
 * everything else) and the transfer size together -- measured at roughly
 * half the CPU time and ~1/14th the bytes for servicelist at that scale.
 */
export async function fetchHostObjectDetails(): Promise<Record<string, HostObjectDetails>> {
	const data = await fetchJson<HostObjectListData>('objectjson.cgi', {
		query: 'hostlist',
		details: 'true',
		fields: 'address notes_url action_url icon_image',
	});
	return data.hostlist ?? {};
}

/** statusjson.cgi's service state enum (ok/warning/critical/unknown/pending). */
export type ServiceStatusValue = 'ok' | 'warning' | 'unknown' | 'critical' | 'pending';

export interface ServiceStatusDetails {
	status: ServiceStatusValue;
	plugin_output: string;
	last_check: number;
	last_state_change: number;
	notifications_enabled: boolean;
	checks_enabled: boolean;
	accept_passive_checks: boolean;
	is_flapping: boolean;
	scheduled_downtime_depth: number;
	problem_has_been_acknowledged: boolean;
	current_attempt: number;
	max_attempts: number;
	/** See HostStatusDetails's matching fields -- same "already in the
	    response" story. */
	next_check: number;
	should_be_scheduled: boolean;
	check_type: CheckType;
}

const SERVICE_STATUS_FIELDS: Record<keyof ServiceStatusDetails, true> = {
	status: true,
	plugin_output: true,
	last_check: true,
	last_state_change: true,
	notifications_enabled: true,
	checks_enabled: true,
	accept_passive_checks: true,
	is_flapping: true,
	scheduled_downtime_depth: true,
	problem_has_been_acknowledged: true,
	current_attempt: true,
	max_attempts: true,
	next_check: true,
	should_be_scheduled: true,
	check_type: true,
};

/** { hostName: { serviceDescription: details } } */
interface ServiceStatusListData {
	servicelist: Record<string, Record<string, ServiceStatusDetails>>;
	totals?: StatusTotalsData;
}

export interface ServiceStatusEntry {
	hostName: string;
	description: string;
	status: ServiceStatusDetails;
}

export interface ServiceStatusResult {
	queryTime: number;
	services: ServiceStatusEntry[];
	/** Only when requested via ListScope.totals. */
	totals: StatusTotals | null;
}

/**
 * servicestatus=/serviceprops= mirror hostFilterParams above, for
 * cgi/statusjson.c's json_status_servicelist(). "unhandled" also passes
 * hoststatus=up pending -- matching cgi/status.c's own "Unhandled" link,
 * this excludes problem services on a host that's itself down/unreachable
 * (noise from the outage, not independently actionable). That specific
 * cross-check only started working server-side once
 * json_status_service_passes_host_selection() was fixed to actually apply
 * host_statuses at all (it accepted the parameter but never checked it).
 */
function serviceFilterParams(filter: ProblemFilterMode): Record<string, string> {
	if (filter === 'problems') {
		return { servicestatus: 'warning unknown critical' };
	}
	if (filter === 'unhandled') {
		return { servicestatus: 'warning unknown critical', serviceprops: 'no_scheduled_downtime unacknowledged', hoststatus: 'up pending' };
	}
	return {};
}

/** See fetchHostStatusDetails's comment -- same bug, same fix, for "status". */
export async function fetchServiceStatusDetails(filter: ProblemFilterMode = 'all', scope: ListScope = {}): Promise<ServiceStatusResult> {
	const { data, queryTime } = await fetchJsonWithResult<ServiceStatusListData>('statusjson.cgi', {
		query: 'servicelist',
		details: 'true',
		formatoptions: 'enumerate',
		fields: fieldsParam(SERVICE_STATUS_FIELDS),
		...serviceFilterParams(filter),
		...listScopeParams(scope),
	});
	const services: ServiceStatusEntry[] = [];
	for (const [hostName, byDescription] of Object.entries(data.servicelist ?? {})) {
		for (const [description, status] of Object.entries(byDescription)) {
			services.push({ hostName, description, status });
		}
	}
	return { queryTime, services, totals: toStatusTotals(data.totals) };
}

export interface ServiceObjectDetails {
	notes_url?: string;
	action_url?: string;
	icon_image?: string;
}

/** { hostName: { serviceDescription: details } } */
interface ServiceObjectListData {
	servicelist: Record<string, Record<string, ServiceObjectDetails>>;
}

/** Keyed by "hostName\u0000description" for O(1) lookup per row. */
export async function fetchServiceObjectDetails(): Promise<Map<string, ServiceObjectDetails>> {
	const data = await fetchJson<ServiceObjectListData>('objectjson.cgi', {
		query: 'servicelist',
		details: 'true',
		fields: 'notes_url action_url icon_image',
	});
	const out = new Map<string, ServiceObjectDetails>();
	for (const [hostName, byDescription] of Object.entries(data.servicelist ?? {})) {
		for (const [description, details] of Object.entries(byDescription)) {
			out.set(`${hostName}\u0000${description}`, details);
		}
	}
	return out;
}

export interface ServiceGroupMember {
	host_name: string;
	service_description: string;
}

export interface ServiceGroupDetails {
	group_name: string;
	alias: string;
	members: ServiceGroupMember[];
}

interface ServiceGroupListData {
	servicegrouplist: Record<string, ServiceGroupDetails>;
}

export async function fetchServiceGroups(): Promise<ServiceGroupDetails[]> {
	const data = await fetchJson<ServiceGroupListData>('objectjson.cgi', {
		query: 'servicegrouplist',
		details: 'true',
	});
	return Object.values(data.servicegrouplist ?? {});
}

export interface HostGroupDetails {
	group_name: string;
	alias: string;
	members: string[];
}

interface HostGroupListData {
	hostgrouplist: Record<string, HostGroupDetails>;
}

export async function fetchHostGroups(): Promise<HostGroupDetails[]> {
	const data = await fetchJson<HostGroupListData>('objectjson.cgi', {
		query: 'hostgrouplist',
		details: 'true',
	});
	return Object.values(data.hostgrouplist ?? {});
}

/** statusjson.cgi's comment_type/entry_type enums -- see cgi/jsonutils.c's
    svm_comment_types/svm_comment_entry_types for the string values
    (formatoptions=enumerate always passed, matching every other enum in
    this file). */
export type CommentType = 'host' | 'service';
export type CommentEntryType = 'user' | 'downtime' | 'flapping' | 'acknowledgement';

export interface CommentEntry {
	comment_id: number;
	comment_type: CommentType;
	entry_type: CommentEntryType;
	persistent: boolean;
	entry_time: number;
	expires: boolean;
	expire_time: number;
	host_name: string;
	/** present when comment_type === 'service' */
	service_description?: string;
	author: string;
	comment_data: string;
}

/** statusjson.cgi?query=commentlist&details=true -- data.commentlist is an
    object keyed by comment_id (as a string), matching hostlist/servicelist's
    details=true shape. */
interface CommentListData {
	commentlist: Record<string, CommentEntry>;
}

export async function fetchComments(): Promise<CommentEntry[]> {
	const data = await fetchJson<CommentListData>('statusjson.cgi', {
		query: 'commentlist',
		details: 'true',
		formatoptions: 'enumerate',
	});
	return Object.values(data.commentlist ?? {});
}

/** Acknowledgement comments only -- the lists read their "[until ...]"
    expiry markers (see quickactions.ts). Server-side entrytypes= keeps
    this small next to the user/downtime comments a busy install piles up. */
export async function fetchAckComments(): Promise<CommentEntry[]> {
	const data = await fetchJson<CommentListData>('statusjson.cgi', {
		query: 'commentlist',
		details: 'true',
		formatoptions: 'enumerate',
		entrytypes: 'acknowledgement',
	});
	return Object.values(data.commentlist ?? {});
}

/** cgi/jsonutils.c's svm_downtime_types (the "any" value is a query filter
    option, never actually present on a real downtime object). */
export type DowntimeType = 'host' | 'service';

export interface DowntimeEntry {
	downtime_id: number;
	type: DowntimeType;
	host_name: string;
	/** present when type === 'service' */
	service_description?: string;
	entry_time: number;
	start_time: number;
	flex_downtime_start: number;
	end_time: number;
	fixed: boolean;
	triggered_by: number;
	duration: number;
	is_in_effect: boolean;
	start_notification_sent: boolean;
	author: string;
	comment: string;
}

interface DowntimeListData {
	downtimelist: Record<string, DowntimeEntry>;
}

export async function fetchDowntimes(): Promise<DowntimeEntry[]> {
	const data = await fetchJson<DowntimeListData>('statusjson.cgi', {
		query: 'downtimelist',
		details: 'true',
		formatoptions: 'enumerate',
	});
	return Object.values(data.downtimelist ?? {});
}

/**
 * Shared by hosts.ts/services.ts: mirrors cgi/status.c's
 * hoststatustypes/servicestatustypes/hostprops/serviceprops query-string
 * filters used by side.html.in's "Hosts"/"Services" nav links and their
 * "(Unhandled)" counterparts. Applied server-side now (see
 * hostFilterParams/serviceFilterParams above) -- each file's
 * matchesProblemFilter still re-checks the same criteria client-side as a
 * cheap safety net against the two ever drifting apart, not as the primary
 * filter.
 */
export type ProblemFilterMode = 'all' | 'problems' | 'unhandled';

export interface HostCount {
	up: number;
	down: number;
	unreachable: number;
	pending: number;
}

export interface ServiceCount {
	ok: number;
	warning: number;
	unknown: number;
	critical: number;
	pending: number;
}

/** The "Host/Service Status Totals" panels' numbers -- see listScopeParams. */
export interface StatusTotals {
	host: HostCount;
	service: ServiceCount;
}

/** cgi/statusjson.c's json_status_totals(): the hostcount/servicecount
    query results, nested as-is. */
interface StatusTotalsData {
	hostcount: { count: Partial<HostCount> };
	servicecount: { count: Partial<ServiceCount> };
}

function toStatusTotals(data: StatusTotalsData | undefined): StatusTotals | null {
	if (!data) return null;
	const h = data.hostcount.count;
	const sv = data.servicecount.count;
	return {
		host: { up: h.up ?? 0, down: h.down ?? 0, unreachable: h.unreachable ?? 0, pending: h.pending ?? 0 },
		service: { ok: sv.ok ?? 0, warning: sv.warning ?? 0, unknown: sv.unknown ?? 0, critical: sv.critical ?? 0, pending: sv.pending ?? 0 },
	};
}

/**
 * Group scope for a hostlist/servicelist fetch, plus totals=true: every
 * statusjson.cgi request re-reads objects.cache and status.dat from scratch
 * (seconds, on a large install, regardless of how small the answer is), so
 * the totals panels ride along on the list request that's being made anyway
 * instead of costing separate hostcount/servicecount requests. Server-side,
 * the totals are scoped by hostgroup/servicegroup only -- the list's own
 * Problems/Unhandled filter never applies to them, matching cgi/status.c's
 * show_host_status_totals()/show_service_status_totals() -- and the host
 * count ignores servicegroup (query=hostcount has no such selector).
 */
export interface ListScope {
	hostgroup?: string;
	servicegroup?: string;
	totals?: boolean;
}

function listScopeParams(scope: ListScope): Record<string, string> {
	const params: Record<string, string> = {};
	if (scope.hostgroup) params.hostgroup = scope.hostgroup;
	if (scope.servicegroup) params.servicegroup = scope.servicegroup;
	if (scope.totals) params.totals = 'true';
	return params;
}

export function statusCgiHostUrl(hostName: string): string {
	const url = new URL(cgiUrl('status.cgi'), window.location.href);
	url.searchParams.set('host', hostName);
	return url.toString();
}

export function extinfoHostUrl(hostName: string): string {
	const url = new URL(cgiUrl('extinfo.cgi'), window.location.href);
	url.searchParams.set('type', '1');
	url.searchParams.set('host', hostName);
	return url.toString();
}

export function extinfoServiceUrl(hostName: string, description: string): string {
	const url = new URL(cgiUrl('extinfo.cgi'), window.location.href);
	url.searchParams.set('type', '2');
	url.searchParams.set('host', hostName);
	url.searchParams.set('service', description);
	return url.toString();
}

/**
 * archivejson.cgi's statechangelist/availability queries, used by trends.ts.
 * Response shapes confirmed against cgi/archivejson.c
 * (json_archive_statechangelist/json_archive_availability et al) -- see
 * archiveutils.c's svm_au_states/svm_au_object_types/svm_au_state_types for
 * the enumerated string values ("formatoptions=enumerate" is always passed
 * here, matching the legacy AngularJS trends-form.js this replaces).
 */

export type ArchiveObjectType = 'host' | 'service';
export type TrendsReportType = 'hosts' | 'services';

/** svm_au_states: host states + service states + a few pseudo-states used
    for "Initial .. Pseudo-State"/"Final .. Pseudo-State" bookend entries. */
export type ArchiveState =
	| 'nodata'
	| 'up'
	| 'down'
	| 'unreachable'
	| 'ok'
	| 'warning'
	| 'critical'
	| 'unknown'
	| 'programstart'
	| 'programend'
	| 'downtimestart'
	| 'downtimeend'
	| 'currentstate';

export interface StateChangeEntry {
	timestamp: number;
	object_type: ArchiveObjectType;
	/** present when object_type === 'host' */
	name?: string;
	/** present when object_type === 'service' */
	host_name?: string;
	description?: string;
	state_type: 'hard' | 'soft' | 'nodata';
	state: ArchiveState;
	plugin_output: string;
}

interface StateChangeListData {
	selectors: { starttime?: number; endtime?: number };
	statechangelist: StateChangeEntry[];
}

export interface StateChangeListParams {
	reportType: TrendsReportType;
	host: string;
	service?: string;
	startTime: number;
	endTime: number;
	includeSoftStates: boolean;
	backtrackedArchives: number;
}

export async function fetchStateChangeList(p: StateChangeListParams): Promise<StateChangeListData> {
	const params: Record<string, string> = {
		query: 'statechangelist',
		formatoptions: 'enumerate bitmask',
		objecttype: p.reportType === 'hosts' ? 'host' : 'service',
		hostname: p.host,
		starttime: String(p.startTime),
		endtime: String(p.endTime),
		statetypes: p.includeSoftStates ? 'hard soft' : 'hard',
		backtrackedarchives: String(p.backtrackedArchives),
	};
	if (p.reportType === 'services' && p.service) {
		params.servicedescription = p.service;
	}
	return fetchJson<StateChangeListData>('archivejson.cgi', params);
}

/** json_archive_host_availability -- duration fields are raw seconds
    (numbers) since "formatoptions=duration" is deliberately not passed. */
export interface HostAvailability {
	name?: string;
	time_up: number;
	time_down: number;
	time_unreachable: number;
	scheduled_time_up: number;
	scheduled_time_down: number;
	scheduled_time_unreachable: number;
	time_indeterminate_nodata: number;
	time_indeterminate_notrunning: number;
}

/** json_archive_service_availability */
export interface ServiceAvailability {
	host_name?: string;
	description?: string;
	time_ok: number;
	time_warning: number;
	time_critical: number;
	time_unknown: number;
	scheduled_time_ok: number;
	scheduled_time_warning: number;
	scheduled_time_critical: number;
	scheduled_time_unknown: number;
	time_indeterminate_nodata: number;
	time_indeterminate_notrunning: number;
}

interface AvailabilityData {
	host?: HostAvailability;
	service?: ServiceAvailability;
}

export interface AvailabilityParams {
	reportType: TrendsReportType;
	host: string;
	service?: string;
	startTime: number;
	endTime: number;
	includeSoftStates: boolean;
}

export async function fetchAvailability(p: AvailabilityParams): Promise<AvailabilityData> {
	const params: Record<string, string> = {
		query: 'availability',
		formatoptions: 'enumerate bitmask',
		availabilityobjecttype: p.reportType,
		hostname: p.host,
		statetypes: p.includeSoftStates ? 'hard soft' : 'hard',
		starttime: String(p.startTime),
		endtime: String(p.endTime),
	};
	if (p.reportType === 'services' && p.service) {
		params.servicedescription = p.service;
	}
	return fetchJson<AvailabilityData>('archivejson.cgi', params);
}

/** trends.cgi's PNG-image export (unchanged C/gd rendering) -- kept as an
    export/print link from the new SPA view rather than ported. */
export function trendsPngUrl(p: StateChangeListParams): string {
	const url = new URL(cgiUrl('trends.cgi'), window.location.href);
	url.searchParams.set('host', p.host);
	if (p.reportType === 'services' && p.service) {
		url.searchParams.set('service', p.service);
	}
	url.searchParams.set('t1', String(p.startTime));
	url.searchParams.set('t2', String(p.endTime));
	if (p.includeSoftStates) {
		url.searchParams.set('includesoftstates', 'yes');
	}
	return url.toString();
}

/**
 * archivejson.cgi?query=notificationlist (json_archive_notificationlist in
 * cgi/archivejson.c). Unlike statechangelist/availability, this isn't
 * scoped to one host/service -- notifications.cgi?contact=all shows
 * everything, so no host/service/contact filter is passed here either.
 */
export type NotificationObjectType = 'host' | 'service';

export interface NotificationEntry {
	timestamp: number;
	object_type: NotificationObjectType;
	/** present when object_type === 'host' */
	name?: string;
	/** present when object_type === 'service' */
	host_name?: string;
	description?: string;
	contact: string;
	/** cgi/archiveutils.c's svm_au_notification_types short keys (e.g.
	    "down", "critical", "recovery" -- the same short key is shared by
	    the host- and service-recovery enum values, disambiguated by
	    object_type, not by this string alone). */
	notification_type: string;
	method: string;
	message: string;
}

interface NotificationListData {
	notificationlist: NotificationEntry[];
}

export interface NotificationListParams {
	startTime: number;
	endTime: number;
}

export async function fetchNotifications(p: NotificationListParams): Promise<NotificationEntry[]> {
	const data = await fetchJson<NotificationListData>('archivejson.cgi', {
		query: 'notificationlist',
		formatoptions: 'enumerate',
		starttime: String(p.startTime),
		endtime: String(p.endTime),
	});
	return data.notificationlist ?? [];
}
