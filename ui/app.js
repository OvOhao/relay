'use strict';
// Relay's panel. The page is drawn by small render functions into three fixed regions (title bar, main view,
// settings page) and patched in place by morph(), so focus, scroll and open menus survive every update.
// Inside those regions, buttons carry data-act (handled by one delegated listener) instead of their own listeners.

/* ---------- i18n ---------- */
const T = {
  en: {
    task_doc: 'Document', open_task: 'Open file', task_overview: 'Task overview',
    app: 'Relay', tabs: 'Sections', tab_overview: 'Overview', tab_accounts: 'Accounts',
    watching: 'Watching', working_n: (n) => `Working · ${n}`, waiting_n: (n) => `${n} waiting`, only_waiting_n: (n) => `Waiting · ${n}`, needs_setup: 'Setup needed',
    settings: 'Settings', open_settings: 'Open settings', back: 'Back',
    // overview
    this_window: 'This window', leader_tag: 'Leader', not_in_pool: 'Not in the pool',
    leader_outside: 'Not needed for Relay to work. Add it only to see its usage here.', add_this: 'Add it',
    leader_pending: 'Start a new session in the Claude app and Relay will recognise which account this window uses.',
    activity: 'Activity', recent: 'Recent', idle: 'Nothing running. Keep working in Claude as usual.',
    stop: 'Stop', starting: 'Starting…', continuing_on: (x) => `Continuing on ${x}`, takeover_tag: 'Takeover',
    waiting_until: time => `All accounts are recharging · continues ${time}`,
    waiting_account: (name, time) => `Waiting for ${name} · back ${time}`,
    waiting_reset: time => `Waiting for quota · back ${time}`, waiting_worker: 'Waiting for a worker',
    finished: 'Finished', failed: 'Could not finish', stopped: 'Stopped', flagged: (f) => `Flagged: ${f} (resolve with relay_ack once checked)`,
    local_tag: 'Local compute',
    local_tip: (l) => `${l.flags.join(', ')}: this job ran heavy computation on this Mac${l.peakCores ? ` (up to ${l.peakCores} cores)` : ''}${l.orphans ? `; ${l.orphans} process${l.orphans === 1 ? '' : 'es'} still running after it ended` : ''}. Experiments belong on servers. Details in relay_poll; resolve with relay_ack.`,
    v_read: (x) => `Reading ${x}`, v_edit: (x) => `Editing ${x}`, v_write: (x) => `Writing ${x}`, v_run: (x) => `Running ${x}`,
    v_search: (x) => `Searching ${x}`, v_find: (x) => `Finding ${x}`, v_list: (x) => `Listing ${x}`, v_fetch: (x) => `Fetching ${x}`,
    v_web: (x) => `Searching the web for ${x}`, v_plan: () => 'Updating the plan', v_agent: (x) => `Delegating ${x}`, v_use: (x) => `Using ${x}`,
    // setup
    get_started: 'Get started', setup_progress: (n) => `${n} of 3 done`,
    s1: 'Add the Claude accounts you own', s1_sub: 'Sign in to each one once. Relay keeps them separate from your main Claude Code login.',
    s1_cli_missing: 'No sign-in found in the command-line Claude Code. The Claude desktop app keeps its own sign-in inside the app, which Relay cannot read: add your other accounts here.',
    s2: 'Which account is this Claude window signed in to?',
    s2_known: (e) => `This window is signed in as ${e}.`,
    s2_known_pool: 'It is in the pool and acts as the leader.', s2_known_outside: 'It does not need to be added: it plans and talks to you while your other accounts do the heavy work.',
    s2_pending: 'Claude desktop app found. Connect below, then start a new session in the app: Relay recognises the account by itself.',
    s2_none: 'No Claude desktop app sign-in found yet. After you connect and start a session, Relay recognises the account by itself.',
    s3: 'Connect to Claude Code', s3_sub: 'Adds two hooks, one tool and one skill to Claude Code (your settings are backed up first). Settings › Remove Relay undoes all of it.',
    connect: 'Connect', start_login: 'Start Relay when I sign in to Windows',
    use_current: 'Use my current login', add_account: 'Add account',
    // accounts
    accounts: 'Accounts', refresh_usage: 'Refresh usage', more_actions: (x) => `More actions for ${x}`,
    ready: 'Ready', working: 'Working now', limited: 'Limited', back_in_pre: 'back in ', back_in_post: '',
    working_jobs: (n, cap) => `Working · ${cap != null ? `${n}/${cap}` : n} job${n === 1 && cap == null ? '' : 's'}`,
    parked_count: (m) => `${m} parked`,
    cap_title: (c) => c.unknown ? `Usage unknown → up to ${c.cap} jobs at once` : c.weekFull ? `Week at 95% or more → ${c.cap ? '1 job, every other worker is full' : 'no job while another worker has room'}` : `Daily spare ${c.spare}%/day → up to ${c.cap} jobs at once`, parked_wakes: (x) => `Parked · wakes ${x}`, more_jobs: (n) => `+${n} more`,
    parked_tip: 'Long-running work was launched and checked; no worker is held until this time, then the same session checks on it.',
    signin_needed: 'Sign-in needed', sign_in: 'Sign in',
    codex_starting: 'Starting…', codex_waiting: 'Waiting for browser…', codex_signedIn: 'Signed in', codex_failed: 'Sign-in failed', codex_cancelled: 'Cancelled', codex_device: 'Use device code', codex_refresh: 'Refresh models',
    codex_resign_title: 'Already signed in — sign in again?', codex_resign_body: (x) => `${x} is signed in. Starting a new sign-in signs it out at once: Codex revokes the current login before it shows the sign-in page or code. If you don’t finish the sign-in, the account stays signed out.`,
    set_leader: 'Set as this window’s account', signin_again: 'Sign in again', remove: 'Remove',
    check_health: 'Check health', health_ok: 'Health ok', health_bad: (x) => `Health: ${x}`, health_checking: 'Checking health…',
    health_tip: (p, at) => `Last health check in ${p} at ${at}: the project's health_checks commands and workspace trust. Relay never changes an account's trust or permissions; relay_health tells you the fix.`,
    prio: { high: 'High priority', low: 'Low priority' },
    confirm_remove_title: 'Remove this account?', confirm_remove: (x) => `${x} will be removed and its saved sign-in on this computer deleted.`,
    usage_5h: '5h', usage_wk: 'Week', usage_fable: 'Fable wk', resets_at: (x) => `resets ${x}`,
    usage_reading: 'Reading usage…', usage_unavailable: 'Usage not available yet', usage_updating: 'Updating…',
    usage_unknown: (why) => `Usage unknown (${why})`,
    usage_failed: 'Could not read usage', usage_from: 'numbers from\u00a0', usage_from_post: '', usage_old: 'numbers are old',
    updated_pre: 'Updated ', updated_post: '', age_now: 'just now', age_s: (s) => `${s}s ago`, age_m: (m) => `${m} min ago`, age_h: (h) => `${h} h ago`, age_d: (d) => (d === 1 ? 'yesterday' : `${d} days ago`),
    model_aria: (x) => `Model: ${x}. Change`, model_tip: 'The model this account uses when Relay runs work on it. A model named in a request wins over this.',
    effort_tip: 'Reasoning effort for jobs on this account. A job can override it.', effort_xhigh: 'Extra high',
    model_default: 'Account default', model_haiku: 'Haiku', model_sonnet: 'Sonnet', model_opus: 'Opus', model_fable: 'Fable', model_custom: 'Other…',
    model_haiku_d: 'Light, saves usage', model_sonnet_d: 'Balanced', model_opus_d: 'Strong, all-round', model_fable_d: 'Most capable, has its own weekly limit',
    model_custom_title: 'Choose a model', model_custom_sub: 'An alias (haiku, sonnet, opus, fable) or a full model id such as claude-haiku-5-5 or claude-fable-5-1. Leave empty for the account default.',
    model_label: 'Model',
    // settings
    set_leaders: 'Leaders', leader_connected: 'Connected', leader_seen: time => `Last seen ${time}`, leader_unseen: 'Never connected',
    leader_inbox: n => `Inbox (${n})`, inbox_for: name => `${name} inbox`, inbox_empty: 'Empty', jobs_for: name => `${name} jobs`,
    leader_name: 'Leader name', leader_provider: 'Provider', leader_add: 'Add leader',
    set_lang: 'Language', set_perm: 'While taking over, Claude may',
    perm_auto: 'Decide like your own window (auto)', perm_auto_d: 'Claude Code’s auto mode: routine commands run, risky ones are refused. Works with the rules below.',
    perm_acceptEdits: 'Edit files', perm_acceptEdits_d: 'Changes files in the project. Shell commands are not run.',
    perm_bypassPermissions: 'Do everything', perm_bypassPermissions_d: 'Also runs commands without asking. Only if you trust the projects.',
    perm_plan: 'Read only', perm_plan_d: 'Reads and plans, changes nothing.',
    set_tools: 'Commands workers may run',
    tools_d: 'Passed to Claude Code as --allowedTools for every worker and takeover. Broad rules such as Bash(python3 *) or Bash(ssh server *) let a worker run anything there, without asking.',
    tools_none: 'None yet: workers can edit files but run no commands (unless “Do everything” is chosen above).',
    tools_add: 'Add a rule…', tools_add_title: 'Allow a command', tools_add_sub: 'A Claude Code permission rule: a tool name, optionally with a pattern in parentheses.',
    tools_label: 'Rule', tools_hint: 'For example: Bash(npm test) · Bash(python3 *) · Bash(git status) · WebFetch', tools_remove: (r) => `Remove ${r}`,
    set_never: 'Commands workers may never run',
    never_d: 'Refused for every worker and takeover, however the command is written (a full path, ./, inside cd … && …). Your own window is not affected.',
    never_none: 'None yet.', never_add: 'Add a rule…', never_add_title: 'Never allow a command', never_hint: 'For example: Bash(git push *) · Bash(bin/tool freeze *) · Bash(ssh server *rm *)',
    set_handoff_tokens: 'Handoff limit (tokens)', set_wake_fresh: 'Idle minutes before a large session wakes fresh',
    set_jobs: 'Jobs', jobs_folder: 'One job at a time per folder', jobs_folder_d: 'Off: several workers work in the same folder at once; only jobs that name overlapping folders (scope) wait for each other.',
    jobs_per: 'Jobs per worker at once', jobs_per_d: 'Each job is its own session; several run side by side on one account, at most 3 (a worker’s card can set its own, up to 6). Jobs are spread: every worker gets one before any gets a second. With every worker full, a new job waits for the first free slot. Parked jobs take no slot.', jobs_any: 'No limit',
    set_presets: 'Task presets', presets_d: 'Background a worker gets in its system prompt for a kind of work: picked by the dispatcher, or applied when a job matches the keywords. Write only what is true about your work; a preset gives context, it lifts no limit.',
    preset_auto: 'Automatic', preset_manual: 'When asked', preset_edit: 'Edit', preset_add: 'Add a preset…', preset_title: 'Task preset',
    preset_id: 'Name used by the dispatcher (id)', preset_name: 'Display name', preset_text: 'Background for the worker', preset_kw: 'Keywords (comma separated)',
    preset_auto_label: 'Apply automatically when a job contains one of the keywords', preset_delete: 'Delete preset',
    set_startup: 'Start with Windows', set_startup_d: 'Relay waits quietly in the tray.',
    set_conn: 'Connection', connected: 'Connected to Claude Code', not_connected: 'Not connected', disconnect: 'Disconnect',
    about: 'About', about_text: 'Relay is an independent tool, not affiliated with Anthropic. Includes code by ZhengGao-30 (MIT).', replay_intro: 'Replay intro',
    danger: 'Danger zone', remove_all: 'Remove Relay…', remove_all_d: 'Take Relay out of Claude Code and restore your settings.',
    remove_all_title: 'Remove Relay?',
    remove_all_confirm: 'Its hooks, tool and skill are removed and your own Claude Code settings go back to how they were. Your saved account sign-ins are kept unless you tick the box below.',
    remove_logins: 'Also delete the saved account sign-ins (you would have to sign in to each account again)',
    removed_done: 'Relay was removed. You can close and uninstall the app now.',
    removed_kept: 'Relay was removed from Claude Code. Your account sign-ins are still saved, so setting Relay up again will not ask you to sign in.',
    // dialogs
    email: 'Email', email_hint: 'Used to pre-fill the sign-in page. Optional.', cancel: 'Cancel', continue: 'Continue', close: 'Close', save: 'Save',
    add_title: 'Add an account', add_sub: 'A browser window opens just for this account.',
    login_title: 'Finish signing in', login_waiting: (x) => `A browser window opened for ${x}. Sign in there and this continues by itself.`,
    login_starting: 'Starting…', login_tip: 'If that browser is already signed in to a different Claude account, open the link in a private window instead.',
    open_again: 'Open again', copy_link: 'Copy link', copied: 'Link copied',
    code_title: 'Paste the code', code_sub: 'The browser page shows a code after you sign in. Paste it here.', code_label: 'Code', submit: 'Submit',
    login_done: 'Signed in', login_failed: 'Sign-in did not finish', try_again: 'Try again',
    conflict_clauth: 'The clauth plugin is on. It deletes the sign-ins of Relay’s accounts whenever a Claude Code session starts. Turn it off in Claude Code’s plugin settings to keep them.',
    no_claude: 'Claude Code was not found on this computer.', get_claude: 'Install Claude Code',
    request_failed: (n) => `Request failed (${n})`, unreachable: (m) => `Could not reach Relay: ${m}`,
    n_leader: (p) => `Leader changed: this window now uses ${p.to || p.outside}`,
    n_done: (p) => `“${p.job.project}” finished on ${p.job.account || 'another account'}`,
    n_failed: (p) => `“${p.job.project}” could not be finished`, n_needs_login: (p) => `${p.account} needs to sign in again`,
    // leader as a worker, tiers, progress checks, dispatch
    worker_takes_jobs: 'Takes jobs', worker_paused: 'Paused', worker_takes_code_jobs: 'Takes code jobs', worker_no_code: 'No code jobs',
    worker_takes_code_jobs_d: 'Off: this Codex account takes no Codex job that may change files (scope / write_paths); read-only Codex reviews still go to it.', takes_jobs: 'Leader takes jobs too', takes_jobs_d: 'Off: jobs only go to your other accounts. On: this account takes jobs like any worker, with its own tier and cap, on its own usage.',
    tier: 'Tier', tier_n: (n) => `Tier ${n}`, tier_tip: 'Who gets jobs first: at the same number of running jobs, tier 1 before tier 2 before tier 3. Every worker still gets one job before any gets a second.',
    max_jobs: (n) => `Up to ${n} job${n === 1 ? '' : 's'}`, max_jobs_less: 'One job fewer at once', max_jobs_more: 'One job more at once',
    max_jobs_tip: (own) => `The most jobs this account runs at once (1 to 6; ${own ? 'its own setting' : 'Settings › Jobs per worker at once until you change it here'}). With less of its week left per day it takes one fewer, then only one.`,
    check_progress: 'Check progress', check_progress_tip: 'Wake this worker’s parked jobs now: each one checks on its work and reports back.',
    check_none: (x) => `${x} has no parked jobs.`, check_started: (n) => `Checking ${n} parked job${n === 1 ? '' : 's'} now…`,
    checking: (x) => `Checking · ${x}`, check_waiting: (x) => `Waiting for a worker · ${x}`, check_open: 'Open the report', check_title: 'Progress check',
    check_outcome: { 'parked again': 'parked again', finished: 'finished' },
    wake_overdue: 'WAKE OVERDUE', wake_overdue_tip: (m) => `The wake was due ${m} min ago. Relay starts a new runner for it at its next minute check, or press Check progress.`,
    n_check: (p) => `Progress check · ${p.title || p.project}: ${(p.check && p.check.short) || '(no report)'}`,
    n_alert: (p) => `Needs action · ${p.title || p.project}: ${p.alert}`,
    dispatch: 'Dispatch', dispatch_title: 'Dispatch a job', dispatch_sub: 'Runs in the background like relay_start. Collect it from any Claude window with relay_poll (cwd).',
    f_task: 'Task', f_task_ph: 'What to do, what “done” looks like, how to check it. The worker sees only this.',
    f_cwd: 'Project folder', f_choose: 'Choose…', f_recent: 'Recent folders', f_thread: 'Thread (optional)', f_thread_hint: 'Reuse a name to continue that line of work; leave empty for a one-off.',
    f_title: 'Title (optional)', f_agent: 'Agent', f_model: 'Model', f_effort: 'Effort', effort_default: 'Default', f_ro: 'Read-only: changes no file',
    f_scope: 'Scope (folders it changes, comma separated)', f_scope_req: 'This project requires a scope for jobs that may change files.',
    f_prio: 'Priority', prio_normal: 'Normal', prio_high: 'High', prio_low: 'Low', f_target: 'Run on', target_auto: 'Automatic', target_leader: (x) => `${x} (leader)`,
    dispatch_go: 'Start', dispatched: (id) => `Started job ${id}. It shows under Activity.`, folder_missing: 'This folder does not exist.',
    set_bgwait: 'Longest wait of a background job', bgwait_d: 'Background jobs (relay_start, parked jobs’ wakes, jobs started here) wait for a free worker or their folder and show their place in line. relay_run still gives up after 30 minutes.',
    bgwait_none: 'No limit', bgwait_h: (h) => `${h} h`,
    set_wake: 'Scheduled wakes', wake_awake: 'Keep the Mac awake for wakes', wake_awake_d: (m) => `From ${m} min before a parked job’s wake until its check ends, Relay keeps the Mac from idle-sleeping (caffeinate). Closing the lid on battery still sleeps it.`,
    wake_before: 'Start this long before the wake', min_n: (n) => `${n} min`,
  },
  zh: {
    task_doc: '文档', open_task: '打开文件', task_overview: '任务概览',
    app: 'Relay', tabs: '分区', tab_overview: '概览', tab_accounts: '账号',
    watching: '守候中', working_n: (n) => `工作中 · ${n}`, waiting_n: (n) => `排队 ${n}`, only_waiting_n: (n) => `排队中 · ${n}`, needs_setup: '需要设置',
    settings: '设置', open_settings: '打开设置', back: '返回',
    this_window: '本窗口', leader_tag: '领队', not_in_pool: '不在号池',
    leader_outside: 'Relay 不需要它也能工作。想在这里看它的额度时再加入号池。', add_this: '加入号池',
    leader_pending: '在 Claude App 里新开一个会话，Relay 就会认出这个窗口用的是哪个账号。',
    activity: '动态', recent: '最近', idle: '暂时没有任务，照常在 Claude 里工作就行。',
    stop: '停止', starting: '正在启动…', continuing_on: (x) => `正在 ${x} 上继续`, takeover_tag: '接管',
    waiting_until: time => `所有账号都在恢复额度 · ${time} 自动继续`,
    waiting_account: (name, time) => `等待 ${name} · ${time} 恢复额度`,
    waiting_reset: time => `等待额度恢复 · ${time} 自动继续`, waiting_worker: '等待空闲的 worker',
    finished: '已完成', failed: '未能完成', stopped: '已停止', flagged: (f) => `有标记：${f}（核查后用 relay_ack 标为已处理）`,
    local_tag: '本机计算',
    local_tip: (l) => `${l.flags.join('、')}：这个任务在本机跑了大量计算${l.peakCores ? `（最高 ${l.peakCores} 个核）` : ''}${l.orphans ? `；结束后还有 ${l.orphans} 个进程在跑` : ''}。实验应放在服务器上。详情见 relay_poll，核查后用 relay_ack 标为已处理。`,
    v_read: (x) => `正在读取 ${x}`, v_edit: (x) => `正在编辑 ${x}`, v_write: (x) => `正在写入 ${x}`, v_run: (x) => `正在运行 ${x}`,
    v_search: (x) => `正在搜索 ${x}`, v_find: (x) => `正在查找 ${x}`, v_list: (x) => `正在列出 ${x}`, v_fetch: (x) => `正在获取 ${x}`,
    v_web: (x) => `正在网上搜索 ${x}`, v_plan: () => '正在更新计划', v_agent: (x) => `正在委派 ${x}`, v_use: (x) => `正在使用 ${x}`,
    get_started: '开始设置', setup_progress: (n) => `已完成 ${n}/3`,
    s1: '添加你拥有的 Claude 账号', s1_sub: '每个账号登录一次即可，和你平时的 Claude Code 登录互不干扰。',
    s1_cli_missing: '命令行版 Claude Code 里没有登录。Claude 桌面 App 的登录保存在 App 内部，Relay 读不到也不会去读：请在这里添加你的其他账号。',
    s2: '这个 Claude 窗口登录的是哪个账号？',
    s2_known: (e) => `这个窗口登录的是 ${e}。`,
    s2_known_pool: '它在号池里，作为领队使用。', s2_known_outside: '不需要添加：它负责规划并和你对话，重活交给你的其他账号。',
    s2_pending: '已检测到 Claude 桌面 App 的登录。先在下面点“连接”，然后在 App 里新开一个会话，Relay 会自动认出是哪个账号。',
    s2_none: '暂未发现 Claude 桌面 App 的登录。连接之后开始一个会话，Relay 会自动认出账号。',
    s3: '连接 Claude Code', s3_sub: '给 Claude Code 加两条钩子、一个工具和一个技能（会先备份你的设置）。在 设置 › 移除 Relay 里可全部撤销。',
    connect: '连接', start_login: '登录 Windows 时自动启动 Relay',
    use_current: '使用当前登录', add_account: '添加账号',
    accounts: '账号', refresh_usage: '刷新额度', more_actions: (x) => `${x} 的更多操作`,
    ready: '就绪', working: '正在工作', limited: '额度用完', back_in_pre: '', back_in_post: ' 后恢复',
    working_jobs: (n, cap) => `正在工作 · ${cap != null ? `${n}/${cap}` : n} 个任务`,
    parked_count: (m) => `挂起 ${m}`,
    cap_title: (c) => c.unknown ? `额度未知 → 同时最多 ${c.cap} 个任务` : c.weekFull ? `本周额度已用 95% 以上 → ${c.cap ? '其他 worker 都满了，可接 1 个' : '其他 worker 有空位时不接任务'}` : `每天可用余量 ${c.spare}%/天 → 同时最多 ${c.cap} 个任务`, parked_wakes: (x) => `已挂起 · ${x} 回来检查`, more_jobs: (n) => `还有 ${n} 个`,
    parked_tip: '长时间运行的任务已启动并确认在跑；到这个时间之前不占用任何 worker，到时同一个会话回来检查。',
    signin_needed: '需要重新登录', sign_in: '登录',
    codex_starting: '正在启动…', codex_waiting: '等待浏览器…', codex_signedIn: '已登录', codex_failed: '登录失败', codex_cancelled: '已取消', codex_device: '使用设备代码', codex_refresh: '刷新模型',
    codex_resign_title: '已经登录，要重新登录吗？', codex_resign_body: (x) => `${x} 目前已登录。开始新的登录会立刻让它退出：Codex 会先作废当前登录，再显示登录页面或代码。如果不完成登录，这个账号会一直处于未登录状态。`,
    set_leader: '设为本窗口的账号', signin_again: '重新登录', remove: '移除',
    check_health: '检查健康状态', health_ok: '健康', health_bad: (x) => `健康：${x}`, health_checking: '正在检查…',
    health_tip: (p, at) => `${p} 的上次健康检查（${at}）：项目 health_checks 里的命令和工作区信任。Relay 不会改账号的信任或权限；relay_health 会给出修复方法。`,
    prio: { high: '高优先级', low: '低优先级' },
    confirm_remove_title: '移除这个账号？', confirm_remove: (x) => `将移除 ${x}，并删除本机上保存的登录信息。`,
    usage_5h: '5小时', usage_wk: '本周', usage_fable: 'Fable 周', resets_at: (x) => `${x} 恢复`,
    usage_reading: '读取额度中…', usage_unavailable: '额度暂时读不到', usage_updating: '更新中…',
    usage_unknown: (why) => `额度未知（${why}）`,
    usage_failed: '额度读取失败', usage_from: '显示的是', usage_from_post: '的数据', usage_old: '显示的是旧数据',
    updated_pre: '', updated_post: '更新', age_now: '刚刚', age_s: (s) => `${s} 秒前`, age_m: (m) => `${m} 分钟前`, age_h: (h) => `${h} 小时前`, age_d: (d) => (d === 1 ? '昨天' : `${d} 天前`),
    model_aria: (x) => `模型：${x}。点击更改`, model_tip: 'Relay 在这个账号上干活时用的模型。请求里单独指定了模型时，以请求为准。',
    effort_tip: '这个账号运行任务时的思考强度。任务里单独指定时，以任务为准。', effort_xhigh: '超高',
    model_default: '账号默认', model_haiku: 'Haiku', model_sonnet: 'Sonnet', model_opus: 'Opus', model_fable: 'Fable', model_custom: '其他…',
    model_haiku_d: '轻量，省额度', model_sonnet_d: '均衡', model_opus_d: '强，全面', model_fable_d: '能力最强，单独计周额度',
    model_custom_title: '选择模型', model_custom_sub: '填别名（haiku、sonnet、opus、fable）或完整模型 ID，比如 claude-haiku-5-5、claude-fable-5-1。留空表示账号默认。',
    model_label: '模型',
    set_leaders: '领队', leader_connected: '已连接', leader_seen: time => `上次连接 ${time}`, leader_unseen: '尚未连接',
    leader_inbox: n => `收件箱（${n}）`, inbox_for: name => `${name} 的收件箱`, inbox_empty: '暂无消息', jobs_for: name => `${name} 的任务`,
    leader_name: '领队名称', leader_provider: '服务商', leader_add: '添加领队',
    set_lang: '语言', set_perm: '接管期间允许 Claude',
    perm_auto: '像你的窗口一样自动判断（auto）', perm_auto_d: '使用 Claude Code 的 auto 模式：常规命令直接执行，有风险的操作会被拒绝。可以和下面的规则一起用。',
    perm_acceptEdits: '修改文件', perm_acceptEdits_d: '可修改项目内的文件，不执行命令。',
    perm_bypassPermissions: '完全放手', perm_bypassPermissions_d: '同时自动执行命令，不再询问。仅当你信任这些项目时使用。',
    perm_plan: '只读', perm_plan_d: '只阅读和规划，不改动任何文件。',
    set_tools: 'Worker 可以直接运行的命令',
    tools_d: '对每个 worker 和接管任务，都以 --allowedTools 传给 Claude Code。像 Bash(python3 *)、Bash(ssh 服务器 *) 这样宽的规则，等于允许 worker 在那里不经询问运行任何命令。',
    tools_none: '还没有。worker 可以改文件，但不能运行命令（除非上面选了「完全放手」）。',
    tools_add: '添加规则…', tools_add_title: '允许一条命令', tools_add_sub: 'Claude Code 的权限规则：工具名，括号里可以写匹配规则。',
    tools_label: '规则', tools_hint: '例如：Bash(npm test) · Bash(python3 *) · Bash(git status) · WebFetch', tools_remove: (r) => `删除 ${r}`,
    set_never: 'Worker 永远不能运行的命令',
    never_d: '对每个 worker 和接管任务都会拒绝，不管命令怎么写（完整路径、./、放在 cd … && … 里）。不影响你自己的窗口。',
    never_none: '还没有。', never_add: '添加规则…', never_add_title: '禁止一条命令', never_hint: '例如：Bash(git push *) · Bash(bin/tool freeze *) · Bash(ssh 服务器 *rm *)',
    set_handoff_tokens: '交接上限（令牌）', set_wake_fresh: '大上下文唤醒时的新会话等待时间（分钟）',
    set_jobs: '任务', jobs_folder: '同一文件夹一次只跑一个任务', jobs_folder_d: '关闭时，多个 worker 可以同时在同一个文件夹里工作；只有声明的改动范围（scope）重叠的任务才会互相等待。',
    jobs_per: '每个 worker 同时接几个任务', jobs_per_d: '每个任务是独立的会话，同一个账号上可以同时跑几个，最多 3 个（在 worker 卡片上可以单独设置，最多 6 个）。任务会先分散开：每个 worker 都分到一个之后，才会有 worker 接第二个。所有 worker 都满了时，新任务会等第一个空位。挂起的任务不占位置。', jobs_any: '不限',
    set_presets: '任务预设', presets_d: '针对某类工作，写进 worker 系统提示里的背景说明：由 leader 指定，或者任务内容命中关键词时自动套用。只写关于你工作的真实情况；预设提供的是背景，不会解除任何限制。',
    preset_auto: '自动', preset_manual: '指定时', preset_edit: '编辑', preset_add: '添加预设…', preset_title: '任务预设',
    preset_id: 'leader 使用的名称（id）', preset_name: '显示名称', preset_text: '给 worker 的背景说明', preset_kw: '关键词（用逗号分隔）',
    preset_auto_label: '任务里出现任一关键词时自动套用', preset_delete: '删除预设',
    set_startup: '开机时启动', set_startup_d: 'Relay 会安静地待在托盘里。',
    set_conn: '连接', connected: '已连接 Claude Code', not_connected: '未连接', disconnect: '断开',
    about: '关于', about_text: 'Relay 是独立工具，与 Anthropic 无关联。包含 ZhengGao-30 的代码（MIT 许可）。', replay_intro: '重播开场动画',
    danger: '危险操作', remove_all: '移除 Relay…', remove_all_d: '把 Relay 从 Claude Code 里拿掉，并恢复你的设置。',
    remove_all_title: '移除 Relay？',
    remove_all_confirm: '它加的钩子、工具和技能会被移除，你自己的 Claude Code 设置恢复原样。已保存的账号登录会保留，除非你勾选下面的选项。',
    remove_logins: '同时删除已保存的账号登录（之后每个账号都要重新登录）',
    removed_done: 'Relay 已移除，现在可以关闭并卸载这个应用了。',
    removed_kept: 'Relay 已从 Claude Code 里移除。你的账号登录仍然保留，之后重新设置 Relay 不用再登录。',
    email: '邮箱', email_hint: '用于预填登录页面，可不填。', cancel: '取消', continue: '继续', close: '关闭', save: '保存',
    add_title: '添加账号', add_sub: '会为这个账号单独打开一个浏览器窗口。',
    login_title: '完成登录', login_waiting: (x) => `已为 ${x} 打开浏览器窗口。请在其中完成登录，这里会自动继续。`,
    login_starting: '正在启动…', login_tip: '如果该浏览器已登录了另一个 Claude 账号，请改在隐私窗口中打开链接。',
    open_again: '重新打开', copy_link: '复制链接', copied: '链接已复制',
    code_title: '粘贴代码', code_sub: '登录后浏览器页面会显示一段代码，请粘贴到这里。', code_label: '代码', submit: '提交',
    login_done: '登录成功', login_failed: '登录未完成', try_again: '重试',
    conflict_clauth: 'clauth 插件已启用。它会在每次启动 Claude Code 会话时删掉 Relay 账号的登录。要保留登录，请在 Claude Code 的插件设置里停用它。',
    no_claude: '这台电脑上没有找到 Claude Code。', get_claude: '安装 Claude Code',
    request_failed: (n) => `请求失败（${n}）`, unreachable: (m) => `无法连接 Relay：${m}`,
    n_leader: (p) => `领队已切换：这个窗口现在用的是 ${p.to || p.outside}`,
    n_done: (p) => `“${p.job.project}”已完成`,
    n_failed: (p) => `“${p.job.project}”未能完成`, n_needs_login: (p) => `${p.account} 需要重新登录`,
    worker_takes_jobs: '接任务', worker_paused: '已暂停接任务', worker_takes_code_jobs: '接写代码任务', worker_no_code: '不接写代码任务',
    worker_takes_code_jobs_d: '关闭时这个 Codex 账号不接会改文件的 Codex 任务（带 scope / write_paths 的）；只读的 Codex 审查任务照常交给它。', takes_jobs: '主账号也接任务', takes_jobs_d: '关闭时任务只交给你的其他账号。打开后这个账号也像普通 worker 一样接任务（有自己的档位和上限），用的是它自己的额度。',
    tier: '档位', tier_n: (n) => `${n} 档`, tier_tip: '谁先接任务：正在跑的任务数一样时，1 档先于 2 档，2 档先于 3 档。每个 worker 仍然先各分到一个任务，才会有人接第二个。',
    max_jobs: (n) => `最多 ${n} 个任务`, max_jobs_less: '同时少接一个任务', max_jobs_more: '同时多接一个任务',
    max_jobs_tip: (own) => `这个账户同时最多接几个任务（1 到 6；${own ? '这个账户自己的设置' : '在这里改之前用“设置 › 每个 worker 同时接几个任务”'}）。每天剩下的周额度少时，少接一个，再少时只接一个。`,
    check_progress: '检查进度', check_progress_tip: '立刻唤醒这个 worker 挂起的任务：每个任务看一下进展并汇报。',
    check_none: (x) => `${x} 没有挂起的任务。`, check_started: (n) => `正在检查 ${n} 个挂起的任务…`,
    checking: (x) => `正在检查 · ${x}`, check_waiting: (x) => `在等空闲的 worker · ${x}`, check_open: '查看完整报告', check_title: '进度检查',
    check_outcome: { 'parked again': '已再次挂起', finished: '已完成' },
    wake_overdue: '唤醒超时', wake_overdue_tip: (m) => `本该在 ${m} 分钟前唤醒。Relay 每分钟检查一次，会为它重新启动；也可以点“检查进度”。`,
    n_check: (p) => `进度检查 · ${p.title || p.project}：${(p.check && p.check.short) || '（没有报告）'}`,
    n_alert: (p) => `需要处理 · ${p.title || p.project}：连续多次唤醒没有进展（${p.alert}）`,
    dispatch: '派任务', dispatch_title: '派任务', dispatch_sub: '像 relay_start 一样在后台运行。在任何 Claude 窗口里用 relay_poll（cwd）都能取回结果。',
    f_task: '任务内容', f_task_ph: '要做什么、做到什么程度算完成、怎么验证。worker 只看得到这里写的内容。',
    f_cwd: '项目文件夹', f_choose: '选择…', f_recent: '最近的文件夹', f_thread: '线程名（可选）', f_thread_hint: '用同一个名字可以接着之前那条线的工作；一次性任务留空。',
    f_title: '标题（可选）', f_agent: 'Agent', f_model: '模型', f_effort: '思考强度', effort_default: '默认', f_ro: '只读：不改任何文件',
    f_scope: '改动范围 scope（会改的文件夹，用逗号分隔）', f_scope_req: '这个项目要求可能改文件的任务写明 scope。',
    f_prio: '优先级', prio_normal: '普通', prio_high: '高', prio_low: '低', f_target: '分配给', target_auto: '自动分配', target_leader: (x) => `${x}（主账号）`,
    dispatch_go: '开始', dispatched: (id) => `已开始任务 ${id}，可以在“动态”里看到。`, folder_missing: '这个文件夹不存在。',
    set_bgwait: '后台任务最多等多久', bgwait_d: '后台任务（relay_start、挂起任务的唤醒、从这里派的任务）会排队等空闲的 worker 或文件夹，并显示排第几。relay_run 仍然最多等 30 分钟。',
    bgwait_none: '不限', bgwait_h: (h) => `${h} 小时`,
    set_wake: '定时唤醒', wake_awake: '唤醒时不让 Mac 睡眠', wake_awake_d: (m) => `从挂起任务唤醒前 ${m} 分钟到检查结束，Relay 用 caffeinate 阻止 Mac 闲置睡眠。用电池时合上盖子仍会睡眠。`,
    wake_before: '提前多久开始', min_n: (n) => `${n} 分钟`,
  },
};
let LANG = 'en';
// macOS words where the Windows ones would be wrong: the menu bar instead of the tray, "this Mac" instead of Windows.
const MAC = {
  en: {
    start_login: 'Open Relay when I log in to this Mac', set_startup: 'Open at login', set_startup_d: 'Relay waits quietly in the menu bar.',
    set_panel: 'Panel', set_pin: 'Keep panel open', set_pin_d: 'Otherwise the panel tucks itself away when you click elsewhere.',
    removed_done: 'Relay was removed. You can quit it and move it to the Trash now.',
  },
  zh: {
    start_login: '登录这台 Mac 时自动打开 Relay', set_startup: '登录时打开', set_startup_d: 'Relay 会安静地待在菜单栏里。',
    set_panel: '面板', set_pin: '保持面板打开', set_pin_d: '不勾选时，点击别处面板会自动收起。',
    removed_done: 'Relay 已移除，现在可以退出它并移到废纸篓。',
  },
};
const t = (k, ...a) => {
  const mac = S.platform === 'darwin' ? (MAC[LANG][k] ?? MAC.en[k]) : undefined;
  const v = mac ?? T[LANG][k] ?? T.en[k] ?? k;
  return typeof v === 'function' ? v(...a) : v;
};
function setLang(l) {
  LANG = l === 'zh' ? 'zh' : 'en';
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
}
const LOCALE = () => (LANG === 'zh' ? 'zh-CN' : 'en-US');

/* ---------- DOM helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const SVGNS = 'http://www.w3.org/2000/svg';
const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.5v.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14 3h-4l-.6 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2L10 21h4l.6-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  more: '<circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
  down: '<path d="M7 10l5 5 5-5"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 3 2.5 15 0 18M12 3c-2.5 3-2.5 15 0 18"/>',
  spark: '<path d="M12 3.5c.7 4.3 2.9 6.6 7.2 7.3-4.3.7-6.5 2.9-7.2 7.2-.7-4.3-2.9-6.5-7.2-7.2 4.3-.7 6.5-3 7.2-7.3z"/>',
  layers: '<path d="M12 4l8.5 4.5L12 13 3.5 8.5z"/><path d="M3.5 12.5L12 17l8.5-4.5"/>',
  chat: '<path d="M5 18l-1 3 4-2h9a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3H7a3 3 0 0 0-3 3v9"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  login: '<path d="M10 17l5-5-5-5M15 12H3M14 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
function icon(name, cls = 'ic') {
  const s = document.createElementNS(SVGNS, 'svg');
  for (const [k, v] of Object.entries({ class: cls, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  s.innerHTML = ICONS[name]; // constant markup from ICONS above
  return s;
}
function markSvg() {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '24 20 54 60');
  s.setAttribute('class', 'mark');
  s.setAttribute('aria-hidden', 'true');
  // the Relay mark (build/logo.svg): an R whose leg is handed on as a forward arrow
  s.innerHTML = '<g fill="none" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"><path d="M33 74V27H53a12.5 12.5 0 0 1 0 25H33" stroke="var(--clay)"/><path d="M55 59L70 74M58 74H70V62" stroke="currentColor"/></g>';
  return s;
}
// h(tag, props, ...children). `on*` props add listeners: use them only in dialogs and menus, which are not morphed.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x); // also --custom props
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) return c.forEach(add);
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}

/* ---------- morph: patch the live DOM to match a freshly built tree ---------- */
// Elements are matched by data-key, else by position and tag. Matched elements are kept (so focus, scroll and
// running CSS animations stay) and only their attributes and text change.
const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-key') : null);
function morphNode(cur, next) {
  if (cur.nodeType !== 1) { if (cur.nodeValue !== next.nodeValue) cur.nodeValue = next.nodeValue; return; }
  for (const { name } of [...cur.attributes]) if (!next.hasAttribute(name)) cur.removeAttribute(name);
  for (const { name, value } of next.attributes) if (cur.getAttribute(name) !== value) cur.setAttribute(name, value);
  morphChildren(cur, next);
}
function morphChildren(cur, next) {
  const want = [...next.childNodes];
  const keyed = new Map();
  for (const n of cur.childNodes) { const k = keyOf(n); if (k) keyed.set(k, n); }
  want.forEach((nn, i) => {
    const at = cur.childNodes[i] || null;
    const k = keyOf(nn);
    let m = null;
    if (k) {
      const c = keyed.get(k);
      if (c && c.nodeName === nn.nodeName) { m = c; keyed.delete(k); }
    } else if (at && !keyOf(at) && at.nodeType === nn.nodeType && at.nodeName === nn.nodeName) m = at;
    if (m) { if (m !== at) cur.insertBefore(m, at); morphNode(m, nn); } else cur.insertBefore(nn, at);
  });
  while (cur.childNodes.length > want.length) cur.lastChild.remove();
}
function patch(root, kids) {
  const next = document.createElement('div');
  const add = (c) => { if (Array.isArray(c)) c.forEach(add); else if (c) next.append(c); };
  add(kids);
  morphChildren(root, next);
}

/* ---------- formatting ---------- */
function fmtTime(sec) {
  const d = new Date(sec * 1000);
  const today = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString(LOCALE(), { hour: 'numeric', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString(LOCALE(), { weekday: 'short' })} ${time}`;
}
function fmtCountdown(sec) {
  const s = Math.max(0, Math.floor(sec - Date.now() / 1000));
  const p = (n) => String(n).padStart(2, '0');
  const hh = Math.floor(s / 3600);
  return hh ? `${hh}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`;
}
// How long ago a reading was taken; refreshed by the one-second ticker without re-rendering.
function fmtAge(at) {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (s < 5) return t('age_now');
  if (s < 60) return t('age_s', s);
  if (s < 3600) return t('age_m', Math.floor(s / 60));
  if (s < 86400) return t('age_h', Math.floor(s / 3600));
  return t('age_d', Math.floor(s / 86400));
}
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

/* ---------- api, toasts ---------- */
async function api(path, body) {
  const res = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || t('request_failed', res.status)), { code: data.code });
  return data;
}
function toast(text) {
  const el = h('div', { class: 'toast' }, text);
  $('#toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 200); }, 5000);
}
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };

/* ---------- state ---------- */
const S = {
  accounts: [], jobs: { active: [], recent: [] }, runs: [], connect: { all: false }, leader: null,
  desktop: { detected: false, pending: false }, cli: { loggedIn: false, checked: false }, settings: {},
  login: null, claudeProblem: null, canAutoStart: false, platform: '',
  tab: 'overview', view: 'main', autoStart: null, dirty: false, scroll: {}, recent: [], manual: {}, tabAnim: null,
};
try { if (localStorage.getItem('relay.tab') === 'accounts') S.tab = 'accounts'; } catch { /* storage unavailable */ }
const acctOf = (name) => S.accounts.find((a) => a.name === name);

/* ---------- motion ---------- */
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
// "fresh" is true for a short while after something is first seen on screen, so it can animate in once
// (usage bars grow, percentages count up) and not again on every update or tab switch.
const SEEN = new Map();
function fresh(key, visible) {
  if (reducedMotion()) return false;
  const at = SEEN.get(key);
  if (at === undefined) {
    if (!visible) return false;
    SEEN.set(key, performance.now());
    return true;
  }
  return performance.now() - at < 800;
}
const onScreen = (where) => !BOOT.on && S.view === 'main' && S.tab === where;
const COUNTED = new WeakSet();
function countUp() {
  document.querySelectorAll('[data-count]').forEach((el) => {
    if (COUNTED.has(el)) return;
    COUNTED.add(el);
    const to = Number(el.dataset.count);
    if (reducedMotion()) { el.textContent = `${to}%`; return; }
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / 500);
      el.textContent = `${Math.round(to * (1 - (1 - p) ** 3))}%`;
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/* ---------- launch intro ---------- */
// index.html marks <html class="booting"> on the first load after the app starts (src/intro.js decides);
// the splash animates in CSS while the panel loads underneath, then fades away as the panel rises in.
const BOOT = { on: document.documentElement.classList.contains('booting'), timer: 0 };
const INTRO_MS = 1650;
function startIntro() {
  if (reducedMotion()) return;
  const root = document.documentElement;
  closeMenu(false);
  root.classList.remove('booting', 'boot-out', 'revealing');
  void $('#boot').offsetWidth; // restart the CSS animations
  root.classList.add('booting');
  BOOT.on = true;
  clearTimeout(BOOT.timer);
  BOOT.timer = setTimeout(endIntro, INTRO_MS);
}
function endIntro() {
  if (!BOOT.on) return;
  BOOT.on = false;
  clearTimeout(BOOT.timer);
  const root = document.documentElement;
  root.classList.add('boot-out', 'revealing');
  render();
  setTimeout(() => { if (!BOOT.on) root.classList.remove('booting', 'boot-out'); }, 420);
  setTimeout(() => { if (!BOOT.on) root.classList.remove('revealing'); }, 1100);
}
// any click or key press skips the intro at once (and does not reach the panel underneath)
const skipIntro = (e) => { if (BOOT.on) { e.preventDefault(); e.stopPropagation(); endIntro(); } };
document.addEventListener('pointerdown', skipIntro, true);
document.addEventListener('keydown', skipIntro, true);
window.relayIntro = startIntro;
if (BOOT.on) { if (reducedMotion()) { BOOT.on = false; document.documentElement.classList.remove('booting'); } else BOOT.timer = setTimeout(endIntro, INTRO_MS); }
const labelOf = (name) => acctOf(name)?.label || name;

/* ---------- leader and setup ---------- */
function leaderAccount() {
  const email = (S.leader && S.leader.email || '').toLowerCase();
  return (email && S.accounts.find((a) => a.label.toLowerCase() === email)) || S.accounts.find((a) => a.desktop) || null;
}
const leaderEmail = () => (S.leader && S.leader.email) || leaderAccount()?.label || '';
function setupStatus() {
  const s1 = S.accounts.length > 0;
  const s2 = !!leaderEmail(); // recognised by itself; it informs, it never blocks setup
  const s3 = !!S.connect.all;
  return { s1, s2, s3, complete: s1 && s3 };
}
const autoStartChoice = () => (S.autoStart ?? S.settings.startAtLogin !== false);

/* ---------- small building blocks ---------- */
const TINTS = ['#9a6a45', '#3f6c99', '#56693d', '#9a4565', '#655f9a']; // dark enough for white initials (>= 4.5:1)
const tintOf = (name) => TINTS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % TINTS.length];
const R = 16.5;
const CIRC = 2 * Math.PI * R;

// The avatar's ring: how much of a limited account's window is still to recharge; full while working.
function avatar(a, cls = '') {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('aria-hidden', 'true');
  if (a) {
    const win = (a.blockedReason || '').startsWith('seven_day') ? 7 * 86400 : (a.blockedReason === 'rate' ? 60 : 5 * 3600);
    const left = Math.max(0, Math.min(1, (a.blockedUntil - Date.now() / 1000) / win));
    const shown = a.active ? 1 : a.status === 'limited' ? left : a.status === 'login' ? 1 : 0;
    const mk = (c, off) => {
      const el = document.createElementNS(SVGNS, 'circle');
      for (const [k, v] of Object.entries({ class: c, cx: 18, cy: 18, r: R, 'stroke-dasharray': CIRC.toFixed(2), 'stroke-dashoffset': off.toFixed(2) })) el.setAttribute(k, v);
      return el;
    };
    svg.append(mk('track', 0), mk('ring', CIRC * (1 - shown)));
  }
  const label = a ? a.label : (S.leader && S.leader.email) || '';
  return h('span', { class: `avatar ${cls}` }, svg, h('i', { style: { '--tint': tintOf(a ? a.name : label || '?') } }, (label[0] || '?').toUpperCase()));
}
const stateOf = (a) => (a.active ? 'working' : a.status);
function statusLine(a) {
  const s = stateOf(a);
  const n = (a.work || []).length;
  const cap = a.cap ? a.cap.cap : null; // this worker's own cap from its weekly quota
  const m = (a.parked || []).length; // parked jobs hold no slot, but they wake on this account
  const base = s === 'working' ? (n ? t('working_jobs', n, cap) : t('working'))
    : s === 'limited' ? [t('limited'), ' · ', t('back_in_pre'), h('span', { class: 'num', 'data-cd': a.blockedUntil }, fmtCountdown(a.blockedUntil)), t('back_in_post')]
      : s === 'login' ? t('signin_needed') : t('ready');
  const text = m ? [...[].concat(base), ' · ', t('parked_count', m)] : base;
  return h('div', { class: `status s-${s}`, title: s === 'limited' ? t('resets_at', fmtTime(a.blockedUntil)) : a.cap ? t('cap_title', a.cap) : null }, h('i', { class: 'dot' }), h('span', {}, text));
}
// The spinner is for readings someone is waiting for: an account's first one, or after pressing Refresh.
// Background re-reads (every 30 s while the window is open) only move the quiet "Updated …" text.
function manualPending(a) {
  const at = S.manual[a.name];
  if (!at) return false;
  if ((a.usageTriedAt || a.usageAt || 0) >= at || Date.now() - at > 90000) { delete S.manual[a.name]; return false; }
  return true;
}
function usageBlock(a, where) {
  const u = a.usage;
  if (!u || !(u.session || u.week)) {
    if (a.status === 'login') return null;
    const reading = a.usageBusy || manualPending(a);
    // a failed reading says why (not a bar at 0%): "Usage unknown (timed out after 60 s)"
    const why = a.usageError ? String(a.usageError).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    return h('div', { class: 'u-note', title: a.usageError || null }, reading ? h('span', { class: 'spin sm' }) : null, reading ? t('usage_reading') : why ? t('usage_unknown', why) : t('usage_unavailable'));
  }
  const row = (kind, name, r) => {
    if (!r) return null;
    const pct = Math.round(r.pct);
    const isNew = fresh(`${where}:${a.name}:${kind}`, onScreen(where));
    return h('div', { class: 'u-row' },
      h('span', { class: 'u-k' }, name),
      h('span', { class: 'u-bar', role: 'progressbar', 'aria-label': name, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) },
        h('i', { class: `${r.pct >= 90 ? 'hot' : r.pct >= 70 ? 'warm' : ''} ${isNew ? 'grow' : ''}`.trim(), style: { '--p': (Math.min(100, Math.max(2, r.pct)) / 100).toFixed(3) } })),
      h('span', { class: 'u-pct num', 'data-count': isNew ? String(pct) : null }, `${pct}%`),
      h('span', { class: 'u-reset', title: r.resetsAt ? fmtTime(r.resetsAt) : null }, r.resetsAt ? t('resets_at', fmtTime(r.resetsAt)) : ''));
  };
  // Fable has a weekly limit of its own ("Current week (Fable)"): shown when the account reports it
  const fable = (u.others || []).find((r) => /fable/i.test(r.label || ''));
  return h('div', { class: 'usage' }, row('5h', t('usage_5h'), u.session), row('wk', t('usage_wk'), u.week), row('fable', t('usage_fable'), fable));
}
// The last try failed: say so, and how old the numbers still shown are, instead of a fresh-looking "Updated just now".
const usageFailed = (a) => !!a.usageError && (a.usageTriedAt || 0) > (a.usageAt || 0);
function ageLine(a) {
  if (a.usage && manualPending(a)) return h('span', { class: 'age' }, h('span', { class: 'spin sm' }), t('usage_updating'));
  if (a.usage && usageFailed(a)) {
    return h('span', { class: 'age warn', title: a.usageError }, t('usage_failed'),
      a.usageAt ? ['\u00a0· ', t('usage_from'), h('span', { 'data-age': a.usageAt }, fmtAge(a.usageAt)), t('usage_from_post')] : ['\u00a0· ', t('usage_old')]);
  }
  if (!a.usageAt || !a.usage) return null;
  return h('span', { class: 'age' }, t('updated_pre'), h('span', { 'data-age': a.usageAt }, fmtAge(a.usageAt)), t('updated_post'));
}

// Which model this account's worker runs use by default. The leader is left out: its model is set in the Claude window.
const MODEL_CHOICES = ['haiku', 'sonnet', 'opus', 'fable'];
const modelName = (m) => (!m ? t('model_default') : MODEL_CHOICES.includes(m) ? t(`model_${m}`) : m);
function modelChip(a) {
  const name = modelName(a.model);
  return h('button', { class: 'chip-btn', type: 'button', 'data-act': 'model', 'data-name': a.name, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': t('model_aria', name), title: t('model_tip') },
    icon('layers', 'ic sm'), h('span', {}, name), icon('down', 'ic xs'));
}

const isCodex = (a) => a.provider === 'codex';
// Starting a sign-in signs a healthy account out, so its card leaves these buttons to the ⋯ menu.
const codexNeedsSignIn = (a) => a.status === 'login' || ['starting', 'waiting', 'failed', 'cancelled'].includes(a.codexLogin?.phase);
function codexControls(a) {
  const login = a.codexLogin;
  const active = ['starting', 'waiting'].includes(login?.phase);
  const button = (act, label, extra = {}) => h('button', {
    class: 'btn sm', type: 'button', 'data-act': act, 'data-name': a.name, ...extra,
  }, t(label));
  return [
    modelChip(a),
    h('button', { class: 'chip-btn', type: 'button', 'data-act': 'effort', 'data-name': a.name, 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: t('effort_tip') },
      h('span', {}, `${t('f_effort')} ${a.effort || t('effort_default')}`), icon('down', 'ic xs')),
    ...(codexNeedsSignIn(a) ? [
      button('codex-signin', 'signin_again', { disabled: active, class: a.status === 'login' ? 'btn sm primary' : 'btn sm' }),
      active ? button('codex-cancel', 'cancel') : button('codex-device', 'codex_device'),
    ] : []),
    login ? h('span', { role: 'status', class: 'selectable' }, t('codex_' + login.phase), login.message ? ' · ' + login.message : '') : null,
  ];
}

/* ---------- account cards ---------- */
// What a worker is doing: the titles of the jobs it runs right now (several at once), then its parked jobs.
const SHOWN_JOBS = 4;
function acctJobs(a) {
  const work = a.work || [];
  const parked = a.parked || [];
  const checks = a.checks || [];
  if (!work.length && !parked.length && !checks.length) return null;
  const items = [
    ...work.slice(0, SHOWN_JOBS).map((j) => h('li', { class: 'aj run', 'data-key': `aw-${j.id}`, title: j.project }, h('i', { class: 'dot' }), h('span', { class: 'aj-t' }, j.title || j.project))),
    work.length > SHOWN_JOBS ? h('li', { class: 'aj more', 'data-key': 'aw-more' }, t('more_jobs', work.length - SHOWN_JOBS)) : null,
    // parked jobs; one whose wake is overdue gets a WAKE OVERDUE badge
    ...parked.map((j) => h('li', { class: `aj parked ${j.overdueMin ? 'overdue' : ''}`.trim(), 'data-key': `ap-${j.id}`, title: j.overdueMin ? t('wake_overdue_tip', j.overdueMin) : t('parked_tip') },
      icon('clock', 'ic xs'), j.overdueMin ? h('span', { class: 'badge warn' }, t('wake_overdue')) : null, localTag(j.local),
      h('span', { class: 'aj-s' }, t('parked_wakes', j.wakeAt ? fmtTime(j.wakeAt / 1000) : '?')), h('span', { class: 'aj-t' }, j.title || j.project))),
    // manual progress checks ("Check progress"): running, or their short report (opens the full one)
    ...checks.map((c) => (c.state === 'done'
      ? h('li', { class: 'aj check done', 'data-key': `ac-${c.id}-${c.at}` },
        icon('check', 'ic xs'),
        h('button', { class: 'aj-btn', type: 'button', 'data-act': 'check-report', 'data-id': c.id, title: `${t('check_title')} · ${c.title}${c.outcome ? ` · ${t('check_outcome')[c.outcome] || c.outcome}` : ''}\n${c.short}\n${t('check_open')}` },
          h('span', { class: 'aj-s' }, `${c.title} ·`), h('span', { class: 'aj-t' }, c.short || '—')))
      : h('li', { class: 'aj check busy', 'data-key': `ac-${c.id}-${c.at}`, title: c.note || '' }, h('span', { class: 'spin sm' }),
        h('span', { class: 'aj-t' }, c.state === 'waiting' ? t('check_waiting', c.title) : t('checking', c.title))))),
  ].filter(Boolean);
  return h('ul', { class: 'acct-jobs' }, items);
}
// A worker's tier (1 / 2 / 3) and its "Check progress" button; the leader's switch "Leader takes jobs too".
function tierSeg(a) {
  return h('div', { class: 'seg tier', role: 'radiogroup', 'aria-label': t('tier'), title: t('tier_tip') },
    [1, 2, 3].map((n) => h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(a.tier === n), 'aria-label': t('tier_n', n), tabindex: a.tier === n ? '0' : '-1', 'data-act': 'tier', 'data-name': a.name, 'data-n': String(n) }, String(n))));
}
// A worker's own maximum of jobs at once (accounts.json maxJobs, 1 to MAX_JOBS): "Up to N jobs" between − and +.
const MAX_JOBS = 6;
function maxJobsCtl(a) {
  const n = Number(a.maxJobsEff) || 3;
  const own = a.maxJobs != null;
  const step = (to, label, text) => h('button', { class: 'step-btn', type: 'button', 'data-act': 'max-jobs', 'data-name': a.name, 'data-n': String(to), 'aria-label': label, title: label, disabled: to < 1 || to > MAX_JOBS || undefined }, text);
  return h('div', { class: `maxjobs ${own ? 'own' : ''}`.trim(), role: 'group', 'aria-label': t('max_jobs', n), title: t('max_jobs_tip', own), 'data-key': `amj-${a.name}` },
    step(n - 1, t('max_jobs_less'), '−'), h('span', { class: 'maxjobs-v num' }, t('max_jobs', n)), step(n + 1, t('max_jobs_more'), '+'));
}
function workerControls(a) {
  if (!a.worker) return null;
  return h('div', { class: 'acct-ctl', 'data-key': `actl-${a.name}` },
    h('span', { class: 'ctl-k' }, t('tier')), tierSeg(a), maxJobsCtl(a),
    a.desktop ? null : h('span', {}, t('worker_takes_jobs')),
    a.desktop ? null : switchBtn(a.acceptsJobs, 'takes-jobs', t('worker_takes_jobs'), a.name),
    a.desktop || a.provider !== 'codex' ? null : h('span', { class: 'ctl-pair', title: t('worker_takes_code_jobs_d') }, t('worker_takes_code_jobs'),
      switchBtn(a.acceptsWriteJobs !== false, 'takes-code-jobs', t('worker_takes_code_jobs'), a.name)),
    a.status === 'login' ? null : h('button', { class: 'btn sm push', type: 'button', 'data-act': 'check-progress', 'data-name': a.name, title: t('check_progress_tip') }, icon('refresh', 'ic sm'), t('check_progress')));
}
function leaderSwitch(a) {
  if (!a.desktop || isCodex(a)) return null;
  return h('div', { class: 'acct-opt', 'data-key': `aopt-${a.name}`, title: t('takes_jobs_d') },
    h('span', {}, t('takes_jobs')), switchBtn(a.takesJobs, 'takes-jobs', t('takes_jobs'), a.name));
}
// The worker's latest health check (a project's health_checks and workspace trust): one quiet line when it is fine.
function healthLine(a) {
  const hl = a.health;
  // a check that could not run at a usage limit says nothing about the account: nothing shown (it runs again once ready)
  if (!a.worker || isCodex(a) || ((!hl || hl.limited) && !a.healthBusy)) return null;
  if (a.healthBusy) return h('div', { class: 'acct-health busy', 'data-key': `ah-${a.name}` }, icon('refresh', 'ic xs'), h('span', {}, t('health_checking')));
  const ok = !hl.problems.length;
  return h('div', { class: `acct-health ${ok ? 'ok' : 'bad'}`, 'data-key': `ah-${a.name}`, title: t('health_tip', hl.project, fmtTime(hl.at / 1000)) },
    icon(ok ? 'check' : 'alert', 'ic xs'), h('span', { class: 'aj-t' }, ok ? t('health_ok') : t('health_bad', hl.problems.join(', '))), h('span', { class: 'aj-s' }, `· ${hl.project}`));
}
function accountCard(a, { overview = false } = {}) {
  const s = stateOf(a);
  const codex = isCodex(a);
  const foot = [
    ...(codex ? codexControls(a) : !overview && !a.desktop ? [modelChip(a)] : []),
    a.status === 'login' && !codex ? h('button', { class: 'btn sm', type: 'button', 'data-act': 'signin', 'data-name': a.name }, icon('login', 'ic sm'), t('sign_in')) : null,
    ageLine(a),
  ].filter(Boolean);
  return h('article', { class: `card acct is-${s}`, 'data-key': `a-${a.name}`, 'aria-label': a.label },
    h('div', { class: 'acct-head' },
      avatar(a),
      h('div', { class: 'acct-id' },
        h('div', { class: 'acct-line' },
          h('span', { class: 'email selectable', title: a.label }, a.label),
          !a.desktop && a.acceptsJobs === false ? h('span', { class: 'badge warn' }, t('worker_paused')) : null,
          !a.desktop && codex && a.acceptsJobs !== false && a.acceptsWriteJobs === false ? h('span', { class: 'badge warn', title: t('worker_takes_code_jobs_d') }, t('worker_no_code')) : null,
          a.desktop && !overview ? h('span', { class: 'tag accent' }, t('leader_tag')) : null,
          codex ? h('span', { class: 'tag codex' }, a.plan ? cap(a.plan) : 'Codex') : a.plan ? h('span', { class: 'tag' }, cap(a.plan)) : null),
        statusLine(a)),
      overview ? null : h('button', { class: 'icon-btn', type: 'button', 'data-act': 'more', 'data-name': a.name, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': t('more_actions', a.label), title: t('more_actions', a.label) }, icon('more'))),
    overview ? null : acctJobs(a),
    overview ? null : healthLine(a),
    usageBlock(a, overview ? 'overview' : 'accounts'),
    leaderSwitch(a),
    overview ? null : workerControls(a),
    foot.length ? h('div', { class: codex ? 'acct-foot codex' : 'acct-foot' }, foot) : null);
}

/* ---------- jobs ---------- */
// A worker's last tool call ("Edit src/app.js") told the friendly way ("Editing app.js"); prose stays as it is.
const VERBS = {
  Read: ['v_read', 'file', true], Edit: ['v_edit', 'pencil', true], MultiEdit: ['v_edit', 'pencil', true], NotebookEdit: ['v_edit', 'pencil', true],
  Write: ['v_write', 'file', true], Bash: ['v_run', 'terminal'], PowerShell: ['v_run', 'terminal'], Grep: ['v_search', 'search', 'base'],
  Glob: ['v_find', 'search'], LS: ['v_list', 'search', 'base'], WebFetch: ['v_fetch', 'globe'], WebSearch: ['v_web', 'globe'],
  TodoWrite: ['v_plan', 'check'], Task: ['v_agent', 'spark'], Agent: ['v_agent', 'spark'],
};
function liveLine(line) {
  const raw = String(line || '').trim();
  const sp = raw.search(/\s/);
  const tool = sp < 0 ? raw : raw.slice(0, sp);
  let arg = sp < 0 ? '' : raw.slice(sp + 1).trim();
  if (arg.startsWith('{')) arg = (/"(?:query|description|prompt|command|file_path|path|pattern|url)"\s*:\s*"([^"]*)/.exec(arg) || [])[1] || '';
  const mcp = /^mcp__.+?__(.+)$/.exec(tool);
  if (mcp) return { ic: 'spark', text: t('v_use', mcp[1].replace(/_/g, ' ')) };
  const v = VERBS[tool];
  if (!v) return { ic: 'chat', text: raw, prose: true };
  const [key, ic, isPath] = v;
  if (isPath && arg) {
    if (isPath === true && !/[\\/.]/.test(arg)) return { ic: 'chat', text: raw, prose: true }; // prose that happens to start with "Read"
    arg = baseName(arg);
  }
  if (key === 'v_fetch') { try { arg = new URL(arg).host; } catch { /* keep as is */ } }
  return { ic, text: t(key, arg).trim() };
}
function liveRow(line) {
  if (!line) return null;
  const l = liveLine(line);
  return h('div', { class: `job-live ${l.prose ? 'prose' : ''}`, title: line }, icon(l.ic, 'ic sm'), h('span', {}, l.text));
}
function workerLine(account, model) {
  if (!account) return h('div', { class: 'job-who' }, h('span', { class: 'who' }, t('starting')));
  return h('div', { class: 'job-who' }, h('span', { class: 'who selectable', title: labelOf(account) }, labelOf(account)), model ? h('span', { class: 'model', title: model }, `\u00a0· ${model}`) : null); // a flex item drops a plain leading space
}
function resetView(r) {
  // A queued ticket can already have a reset while it still waits for its folder.
  if (r.status !== 'waiting' || (r.folderPos && !r.pid)) return null;
  // A worker that has already launched can carry its reset only in the ISO
  // reason used by relay_poll and relay_status. Prefer the queue's numeric time.
  const reason = r.waitingUntil && r.pinnedAccount ? '' : r.waitReason || r.lastLine;
  const limit = reason && /^(?:Waiting for a worker: )?waiting for (.+?) — limited until (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(reason);
  const until = r.waitingUntil || (limit && Date.parse(limit[2]) / 1000);
  if (!until) return null;
  const time = fmtTime(until);
  const name = r.pinnedAccount || limit?.[1];
  if (name) return { text: t('waiting_account', name, time), until };
  const all = S.accounts.length && S.accounts.every(a => a.status === 'limited');
  return { text: t(all ? 'waiting_until' : 'waiting_reset', time), until };
}
function resetLine({ text, until }) {
  return h('div', { class: 'job-meta' }, text, ' · ', h('b', { class: 'num', 'data-cd': until }, fmtCountdown(until)));
}
// A job's open LOCAL_HEAVY_COMPUTE / LOCAL_ORPHANS (the tray's sampler): a warning badge.
const localTag = (l) => (l ? h('span', { class: 'badge warn', title: t('local_tip', l) }, t('local_tag')) : null);
function runCard(r) {
  const waiting = r.status === 'waiting';
  const reset = resetView(r);
  return h('article', { class: `card job ${waiting ? 'waiting' : ''}`, 'data-key': `r-${r.id}` },
    h('div', { class: 'job-top' }, h('span', { class: 'job-proj', title: r.cwd }, r.project), r.thread ? h('span', { class: 'tag', title: r.thread }, r.thread) : null,
      r.priority && r.priority !== 'normal' ? h('span', { class: `tag prio-${r.priority}`, title: t('prio')[r.priority] }, t('prio')[r.priority]) : null, localTag(r.local)),
    r.title ? h('div', { class: 'job-title selectable', title: r.title }, r.title) : null,
    waiting ? null : workerLine(r.account || r.ranOn, r.model || acctOf(r.account || r.ranOn)?.model || ''),
    reset ? resetLine(reset) : liveRow(r.lastLine || (waiting && (r.waitReason || t('waiting_worker')))),
    h('div', { class: 'progress', 'aria-hidden': 'true' }));
}
function takeoverCard(j) {
  const waiting = j.status === 'waiting';
  const reset = resetView(j);
  return h('article', { class: `card job ${waiting ? 'waiting' : ''}`, 'data-key': `j-${j.id}` },
    h('div', { class: 'job-top' }, h('span', { class: 'job-proj', title: j.cwd }, j.project), h('span', { class: 'tag accent' }, t('takeover_tag')),
      h('button', { class: 'btn sm quiet', type: 'button', 'data-act': 'stop', 'data-id': j.id }, icon('stop', 'ic sm'), t('stop'))),
    reset ? resetLine(reset)
      : h('div', { class: 'job-who' }, h('span', { class: 'who' }, waiting ? t('waiting_worker') : j.account ? t('continuing_on', labelOf(j.account)) : t('starting'))),
    liveRow(j.lastLine),
    h('div', { class: 'progress', 'aria-hidden': 'true' }));
}
// Recent: finished takeovers and worker runs (from the project ledgers), newest first, one line each.
function recentItems() {
  const takeovers = S.jobs.recent.map((j) => ({
    key: `j-${j.id}`, ok: j.status === 'done', state: j.status === 'done' ? 'finished' : j.status === 'stopped' ? 'stopped' : 'failed',
    title: j.title || j.project, project: j.project, account: j.account || '', at: j.finishedAt || 0,
  }));
  const runs = (S.recent || []).map((r) => ({
    key: `w-${r.at}-${r.project}-${r.thread}`, ok: r.ok, state: r.ok ? 'finished' : 'failed',
    title: r.title || r.thread || r.project, project: r.project, account: r.account, at: r.at, flags: r.flags || [],
  }));
  return [...takeovers, ...runs].sort((a, b) => b.at - a.at).slice(0, 5);
}
function recentView(it) {
  // Keep the account in the tooltip so a long email never crowds out the title.
  const who = it.account ? labelOf(it.account) : '';
  const project = it.project === it.title ? '' : it.project;
  // flags Relay raised that the leader has not resolved yet (relay_ack clears them): a warning badge
  const flagged = it.flags && it.flags.length ? t('flagged', it.flags.join(', ')) : '';
  const details = [project, who, t(it.state)].filter(Boolean).join(' · ');
  return { project, flagged, tooltip: [it.title, details, flagged].filter(Boolean).join('\n') };
}
function recentRow(it) {
  const { project, flagged, tooltip } = recentView(it);
  return h('li', { class: `recent-row ${it.ok ? (flagged ? 'flagged' : 'ok') : 'bad'}`, 'data-key': it.key, title: tooltip },
    icon(it.ok && !flagged ? 'check' : 'alert', 'ic sm'), h('span', { class: 'sr' }, flagged ? `${t(it.state)}. ${flagged}` : t(it.state)),
    h('span', { class: 'recent-title' }, it.title),
    project ? h('span', { class: 'recent-meta' }, project) : null,
    it.at ? h('time', { class: 'num', 'data-age': it.at, datetime: new Date(it.at).toISOString() }, fmtAge(it.at)) : null);
}

/* ---------- setup checklist ---------- */
function switchBtn(on, act, label, name = null) {
  return h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, 'data-act': act, 'data-name': name }, h('i'));
}
function setupCard() {
  const st = setupStatus();
  const firstOpen = !st.s1 ? 1 : !st.s3 ? 3 : !st.s2 ? 2 : 0;
  const doneN = [st.s1, st.s2, st.s3].filter(Boolean).length;
  const who = leaderEmail();
  const inPool = S.accounts.some((a) => a.desktop);
  // step 2 resolves on its own, so it is never greyed out as if it were locked
  const step = (n, done, title, body) => {
    const later = !done && n !== firstOpen && n > firstOpen && n !== 2;
    return h('li', { class: `step ${done ? 'done' : n === firstOpen ? 'now' : later ? 'later' : ''}`, 'data-key': `s${n}` },
      h('span', { class: 'step-n', 'aria-hidden': 'true' }, done ? icon('check', 'ic xs') : String(n)),
      h('div', { class: 'step-body' }, h('div', { class: 'step-title' }, title), done || later ? null : body));
  };
  return h('section', { class: 'card setup', 'aria-labelledby': 'setup-h', 'data-key': 'setup' },
    h('div', { class: 'setup-head' }, h('h2', { id: 'setup-h' }, t('get_started')), h('span', { class: 'muted num' }, t('setup_progress', doneN))),
    h('ol', { class: 'steps' },
      step(1, st.s1, t('s1'), [h('p', {}, t('s1_sub')),
        h('div', { class: 'acts' },
          S.cli.loggedIn ? h('button', { class: 'btn primary', type: 'button', 'data-act': 'import' }, t('use_current')) : null,
          h('button', { class: S.cli.loggedIn ? 'btn' : 'btn primary', type: 'button', 'data-act': 'add' }, icon('plus', 'ic sm'), t('add_account'))),
        S.cli.checked && !S.cli.loggedIn ? h('p', { class: 'tip' }, t('s1_cli_missing')) : null]),
      step(2, st.s2, t('s2'), [h('p', {}, who ? t('s2_known', who) : S.desktop.detected ? t('s2_pending') : t('s2_none')),
        who ? h('p', { class: 'tip' }, inPool ? t('s2_known_pool') : t('s2_known_outside'))
          : S.accounts.length ? h('div', { class: 'chips' }, S.accounts.map((a) =>
            h('button', { class: 'chip-btn', type: 'button', 'aria-pressed': String(!!a.desktop), 'data-act': 'leader', 'data-name': a.name, 'data-key': a.name, title: a.label }, h('span', {}, a.label)))) : null]),
      step(3, st.s3, t('s3'), [h('p', {}, t('s3_sub')),
        h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', 'data-act': 'connect', disabled: !st.s1 || undefined }, t('connect'))),
        S.canAutoStart ? h('div', { class: 'switch-row' }, h('span', {}, t('start_login')), switchBtn(autoStartChoice(), 'setup-autostart', t('start_login'))) : null])));
}

/* ---------- views ---------- */
function titlebar() {
  const st = setupStatus();
  // Running and queued jobs are counted apart: a queued job has no worker yet, so no account shows it as working.
  const waiting = S.runs.filter((r) => r.status === 'waiting').length;
  const running = S.jobs.active.length + S.runs.length - waiting;
  const label = running ? `${t('working_n', running)}${waiting ? ` · ${t('waiting_n', waiting)}` : ''}` : t('only_waiting_n', waiting);
  const pill = running || waiting ? ['busy', label] : st.complete ? ['ok', t('watching')] : ['setup', t('needs_setup')];
  return [
    h('div', { class: 'brand' }, markSvg(), h('span', {}, t('app'))),
    h('span', { class: `pill ${pill[0]}`, role: 'status' }, h('i', { class: 'dot' }), pill[1]),
    h('button', { class: `icon-btn gear ${S.view === 'settings' ? 'on' : ''}`, type: 'button', 'data-act': 'settings', 'aria-label': t('open_settings'), 'aria-pressed': String(S.view === 'settings'), title: t('settings') }, icon('gear')),
  ];
}
function tabsBar() {
  const tab = (id) => h('button', {
    class: 'seg-btn', type: 'button', role: 'tab', id: `tab-${id}`, 'aria-controls': `panel-${id}`, 'aria-selected': String(S.tab === id),
    tabindex: S.tab === id ? '0' : '-1', 'data-act': 'tab', 'data-tab': id,
  }, t(`tab_${id}`));
  return h('div', { class: 'tabs-bar' }, h('div', { class: 'seg', role: 'tablist', 'aria-label': t('tabs') }, tab('overview'), tab('accounts')));
}
function taskMarkdown(text) {
  return text.split('\n').filter(Boolean).map(line => {
    if (line.startsWith('### ')) return h('h4', {}, line.slice(4));
    if (line.startsWith('## ')) return h('h3', {}, line.slice(3));
    if (line.startsWith('# ')) return h('h2', {}, line.slice(2));
    return h('p', { class: 'selectable' }, line.replace(/^- /, '• '));
  });
}
async function taskSheet(selector) {
  try {
    const doc = await api('/api/tasks/document', selector);
    sheet(d => d.append(...taskMarkdown(taskText(doc.text)), actions(
      ...(doc.canOpen ? [btn(t('open_task'), () => api('/api/tasks/document', { ...selector, open: true }).catch(e => toast(e.message)))] : []),
      btn(t('close'), () => d.close()))));
  } catch (e) { toast(e.message); }
}
const taskOpen = new Set();
let taskFilter = '';
const taskWords = {
  zh: { active: '进行中', running: '进行中', queued: '排队中', parked: '挂起', action: '需要处理', decision: '等你决定',
    today: '今天完成', done: '已完成', failed: '失败', cancelled: '已取消', earlier: '显示更早', doing: '现在在做', next: '下一步', resolve: '已解决', copy: '复制', pending: '待分配', wakes: '醒' },
  en: { active: 'In progress', running: 'Running', queued: 'Queued', parked: 'Parked', action: 'Needs attention', decision: 'Your decisions',
    today: 'Completed today', done: 'Completed', failed: 'Failed', cancelled: 'Cancelled', earlier: 'Show earlier', doing: 'Working on', next: 'Next step', resolve: 'Resolve', copy: 'Copy', pending: 'Unassigned', wakes: 'wake' },
};
const tw = key => taskWords[LANG][key];
function taskText(value) {
  return String(value || '').replace(/(?:(?<![\w])[A-Za-z]:[\\/]|\\\\|(?<![\w/])\/(?!\/))[^\s"'<>，。；）)]+/gu,
    match => match.split(/[\\/]/).filter(Boolean).pop() || '…')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, iso => new Date(iso).toLocaleString(LOCALE()));
}
function taskToggle(id, label, cls = 'btn sm') {
  return h('button', { type: 'button', class: cls, 'data-act': 'task-toggle', 'data-id': id,
    'aria-expanded': String(taskOpen.has(id)) }, label);
}
function threadCard(row) {
  const done = ['today', 'older'].includes(row.status);
  let badge = tw(done ? 'done' : row.status);
  if (row.status === 'parked' && row.wakeAt) badge += ' · ' + new Date(row.wakeAt).toLocaleTimeString(LOCALE(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) + ' ' + tw('wakes');
  const doing = ['running', 'queued', 'parked', 'waking', 'handoff'].includes(row.doing) ? '' : taskText(row.doing);
  const next = taskText(row.next);
  const planned = next || (!done && taskText(row.goal || row.title));
  const line = doing ? tw('doing') + ' · ' + doing : planned ? tw(row.status === 'running' && !next ? 'doing' : 'next') + ' · ' + planned : '';
  const account = row.account ? taskText(labelOf(row.account)) : tw('pending');
  return h('article', { class: 'thread-card', 'data-key': row.id },
    taskToggle(row.id, [
      h('span', { class: 'thread-badge ' + row.status }, badge),
      h('strong', {}, taskText(row.title)), h('small', {}, taskText(row.thread)),
      line && h('span', { class: 'thread-preview', title: line }, line),
      h('small', {}, row.agent === 'codex' ? '⌘ Codex · ' : row.agent === 'claude' ? '✳ Claude · ' : '',
        account, ' · ', h('span', { 'data-age': row.at }, fmtAge(row.at))),
    ], 'thread-summary'),
    taskOpen.has(row.id) && h('div', { class: 'thread-detail selectable' },
      doing && h('p', {}, tw('doing') + ' · ' + doing), next && h('p', {}, tw('next') + ' · ' + next),
      row.flags.map(f => h('p', {}, f === 'wake_overdue' ? t(f) : taskText(f))), row.questions.map(q => h('p', {}, q.id + ' · ' + taskText(q.text))),
      row.log.map(l => h('small', {}, taskText(l))),
      row.jobs.map(id => h('div', {}, id, ' ', h('button', { class: 'btn sm', 'data-act': 'task-copy', 'data-id': id }, tw('copy')))),
      row.jobs.length > 0 && h('button', { class: 'btn sm', 'data-act': 'task-doc', 'data-owner': row.owner, 'data-id': row.jobs.at(-1) }, t('task_doc'))));
}
function taskGroups(rows, section = 'active') {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.projectId)) groups.set(row.projectId, []);
    groups.get(row.projectId).push(row);
  }
  return [...groups.values()].map(group => h('section', { class: 'task-project', 'data-key': section + group[0].projectId },
    h('h3', {}, taskText(group[0].project)), group.map(threadCard)));
}
function taskOverview() {
  const rows = (S.taskOverviews || []).flatMap(({ owner, threads }) => threads.map(row => ({ ...row, owner })));
  if (!rows.length) return null;
  const order = ['action', 'decision', 'running', 'queued', 'parked'];
  const active = rows.filter(r => order.includes(r.status)).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.at - a.at);
  const working = active.filter(r => ['running', 'queued', 'parked'].includes(r.status));
  const questions = rows.flatMap(row => row.questions.map(q => ({ row, q })));
  const today = rows.filter(r => r.status === 'today');
  const older = rows.filter(r => r.status === 'older');
  const counts = { active: working.length, decision: questions.length, action: active.filter(r => r.status === 'action').length, today: today.length };
  return h('section', { class: 'card task-overview', 'data-key': 'tasks' }, h('h2', {}, t('task_overview')),
    h('div', { class: 'task-filters' }, Object.entries(counts).map(([key, n]) => h('button', {
      class: 'btn sm', 'data-act': 'task-filter', 'data-id': key, 'aria-pressed': String(taskFilter === key),
    }, tw(key) + ' ' + n))),
    taskFilter === 'decision' ? questions.map(({ row, q }) => h('article', { class: 'thread-detail thread-card', 'data-key': q.id },
      h('small', {}, q.id + ' · ' + taskText(row.project)), h('strong', {}, taskText(row.title)), h('p', {}, taskText(q.text)),
      h('button', { class: 'btn sm', 'data-act': 'task-resolve', 'data-owner': row.owner, 'data-id': q.id }, tw('resolve')))) :
      taskGroups(taskFilter === 'today' ? today : taskFilter === 'active' ? working : taskFilter === 'action' ? active.filter(r => r.status === 'action') : active),
    !taskFilter && today.length > 0 && taskToggle('today', tw('today') + ' (' + today.length + ')'),
    !taskFilter && taskOpen.has('today') && taskGroups(today, 'today'),
    !taskFilter && older.length > 0 && taskToggle('older', tw('earlier') + ' (' + older.length + ')'),
    !taskFilter && taskOpen.has('older') && taskGroups(older, 'older'));
}
function overviewPanel() {
  const st = setupStatus();
  const out = [taskOverview()].filter(Boolean);
  if (S.claudeProblem) {
    out.push(h('div', { class: 'notice warn', role: 'alert', 'data-key': 'noclaude' }, icon('alert', 'ic sm'), h('span', {}, t('no_claude')),
      h('a', { href: 'https://claude.com/claude-code', target: '_blank', rel: 'noopener' }, t('get_claude'), icon('external', 'ic xs'))));
  }
  if ((S.conflicts || []).includes('clauth')) {
    out.push(h('div', { class: 'notice warn', role: 'alert', 'data-key': 'clauth' }, icon('alert', 'ic sm'), h('span', {}, t('conflict_clauth'))));
  }
  if (!st.complete) out.push(setupCard());

  // This window (the leader)
  const lead = leaderAccount();
  const outside = S.leader && !S.leader.registered && S.leader.email;
  if (st.complete || lead || outside) {
    let body;
    if (outside) {
      body = h('article', { class: 'card acct', 'data-key': 'lead-out' },
        h('div', { class: 'acct-head' }, avatar(null),
          h('div', { class: 'acct-id' }, h('div', { class: 'acct-line' }, h('span', { class: 'email selectable', title: S.leader.email }, S.leader.email), h('span', { class: 'tag' }, t('not_in_pool'))),
            h('div', { class: 'hint' }, t('leader_outside')))),
        h('div', { class: 'acct-foot' }, h('button', { class: 'btn sm', type: 'button', 'data-act': 'add', 'data-email': S.leader.email }, icon('plus', 'ic sm'), t('add_this'))));
    } else if (lead) {
      body = accountCard(lead, { overview: true });
    } else {
      body = h('div', { class: 'card empty', 'data-key': 'lead-none' }, icon('monitor', 'ic'), h('p', {}, t('leader_pending')));
    }
    out.push(h('section', { class: 'section', 'aria-labelledby': 'h-window', 'data-key': 'window' }, h('div', { class: 'section-head' }, h('h2', { class: 'label', id: 'h-window' }, t('this_window'))), body));
  }

  // Activity
  const running = [...S.runs.map(runCard), ...S.jobs.active.map(takeoverCard)];
  const recent = recentItems();
  if (st.complete || running.length || recent.length) {
    out.push(h('section', { class: 'section', 'aria-labelledby': 'h-act', 'data-key': 'activity' },
      h('div', { class: 'section-head' }, h('h2', { class: 'label', id: 'h-act' }, t('activity')), running.length ? h('span', { class: 'count num' }, String(running.length)) : null,
        h('button', { class: 'btn sm push', type: 'button', 'data-act': 'dispatch', title: t('dispatch_title') }, icon('plus', 'ic sm'), t('dispatch'))),
      running.length ? h('div', { class: 'stack', 'data-key': 'running' }, running) : h('div', { class: 'card empty', 'data-key': 'idle' }, icon('check', 'ic'), h('p', {}, t('idle'))),
      recent.length ? h('div', { class: 'recent', 'data-key': 'recent' }, h('h3', { class: 'sublabel' }, t('recent')), h('ul', { class: 'card list' }, recent.map(recentRow))) : null));
  }
  return out;
}
function accountsPanel() {
  return [
    h('section', { class: 'section', 'aria-labelledby': 'h-accts' },
      h('div', { class: 'section-head' }, h('h2', { class: 'label', id: 'h-accts' }, t('accounts')), h('span', { class: 'count num' }, String(S.accounts.length)),
        h('button', { class: 'icon-btn sm push', type: 'button', 'data-act': 'refresh', 'aria-label': t('refresh_usage'), title: t('refresh_usage') }, icon('refresh'))),
      h('div', { class: 'stack' }, S.accounts.map((a) => accountCard(a))),
      h('button', { class: 'add-row', type: 'button', 'data-act': 'add' }, icon('plus', 'ic sm'), t('add_account'))),
  ];
}
function mainView() {
  return [
    tabsBar(),
    h('div', { class: 'scroll', id: 'main-scroll', 'data-anim': S.tabAnim },
      h('div', { class: 'panel', role: 'tabpanel', id: 'panel-overview', 'aria-labelledby': 'tab-overview', hidden: S.tab !== 'overview' || undefined }, overviewPanel()),
      h('div', { class: 'panel', role: 'tabpanel', id: 'panel-accounts', 'aria-labelledby': 'tab-accounts', hidden: S.tab !== 'accounts' || undefined }, accountsPanel())),
  ];
}
// A list of permission rules in Settings: the commands workers may run, or may never run.
function ruleList(key, desc, none, addLabel) {
  const rules = Array.isArray(S.settings[key]) ? S.settings[key] : [];
  return h('div', { class: 'card list rules' },
    h('p', { class: 'rules-d' }, desc),
    rules.length ? rules.map((r, i) => h('div', { class: 'rule-row', 'data-key': `${key}:${r}` },
      h('code', { class: 'rule selectable' }, r),
      h('button', { class: 'icon-btn sm', type: 'button', 'data-act': 'rule-remove', 'data-list': key, 'data-i': String(i), 'aria-label': t('tools_remove', r), title: t('tools_remove', r) }, icon('trash'))))
      : h('p', { class: 'rules-none' }, none),
    h('div', { class: 'rules-add' }, h('button', { class: 'btn sm', type: 'button', 'data-act': 'rule-add', 'data-list': key }, icon('plus', 'ic sm'), addLabel)));
}
function leaderSettings() {
  const providers = { google: 'Google', openai: 'OpenAI', anthropic: 'Anthropic' };
  const rows = (S.leaders || []).map(l => {
    const seen = !l.lastSeen ? t('leader_unseen') : Date.now() - l.lastSeen < 65000
      ? t('leader_connected') : t('leader_seen', fmtTime(l.lastSeen / 1000));
    return h('div', { class: 'card row leader-row', 'data-key': `leader:${l.name}` },
      h('div', { class: 'row-text' }, h('b', {}, l.name + ' · ' + (providers[l.provider] || l.provider)), h('small', {}, seen)),
      h('div', { class: 'leader-actions' },
        h('button', { class: 'btn sm', type: 'button', 'data-act': 'leader-inbox', 'data-name': l.name }, t('leader_inbox', l.unread)),
        h('button', { class: 'btn sm', type: 'button', 'data-act': 'leader-jobs', 'data-name': l.name }, t('set_jobs')),
        l.automatic ? null : h('button', { class: 'btn sm danger', type: 'button', 'data-act': 'leader-remove', 'data-name': l.name }, t('remove'))));
  });
  return [
    rows,
    S.inboxName ? h('div', { class: 'card leader-detail' }, h('b', {}, t('inbox_for', S.inboxName)), S.inboxMessages.length
      ? S.inboxMessages.map(m => h('div', {}, m.from + ' · ' + m.subject, h('pre', {}, m.body))) : ' · ' + t('inbox_empty')) : null,
    S.jobsName ? h('div', { class: 'card leader-detail' }, h('b', {}, t('jobs_for', S.jobsName)), (S.leaderJobs || []).filter(j => j.ownerLeader === S.jobsName)
      .map(j => h('p', {}, [j.id, tw(j.state) || j.state, j.title].join(' · ')))) : null,
    h('div', { class: 'card row leader-form', 'data-key': 'leader-add' },
      h('input', { id: 'leader-name', type: 'text', placeholder: t('leader_name'), 'aria-label': t('leader_name') }),
      h('select', { id: 'leader-provider', 'aria-label': t('leader_provider') }, Object.entries(providers).map(([value, label]) => h('option', { value }, label))),
      h('button', { class: 'btn', type: 'button', 'data-act': 'leader-add' }, t('leader_add'))),
  ];
}
const PERMS = ['auto', 'acceptEdits', 'bypassPermissions', 'plan'];
function settingsView() {
  const lang = S.settings.language === 'zh' ? 'zh' : 'en';
  const perm = S.settings.permissionMode || 'acceptEdits';
  const group = (id, title, ...body) => h('section', { class: 'group', 'aria-labelledby': `g-${id}` }, h('h2', { class: 'label', id: `g-${id}` }, title), ...body);
  const langBtn = (l, label) => h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(lang === l), tabindex: lang === l ? '0' : '-1', 'data-act': 'lang', 'data-lang': l, lang: l === 'zh' ? 'zh-CN' : 'en' }, label);
  return [
    h('div', { class: 'page-head' },
      h('button', { class: 'icon-btn', type: 'button', 'data-act': 'back', 'aria-label': t('back'), title: t('back') }, icon('back')),
      h('h1', { id: 'set-h' }, t('settings'))),
    h('div', { class: 'scroll', id: 'settings-scroll' }, h('div', { class: 'panel' },
      group('leaders', t('set_leaders'), leaderSettings()),
      group('lang', t('set_lang'), h('div', { class: 'card row' },
        h('div', { class: 'seg wide', role: 'radiogroup', 'aria-labelledby': 'g-lang' }, langBtn('en', 'English'), langBtn('zh', '中文')))),
      group('perm', t('set_perm'), h('div', { class: 'card list', role: 'radiogroup', 'aria-labelledby': 'g-perm' }, PERMS.map((m) =>
        h('button', { class: 'radio-row', type: 'button', role: 'radio', 'aria-checked': String(m === perm), tabindex: m === perm ? '0' : '-1', 'data-act': 'perm', 'data-mode': m },
          h('i', { class: 'radio' }), h('span', { class: 'rr-text' }, h('b', {}, t(`perm_${m}`)), h('small', {}, t(`perm_${m}_d`))))))),
      group('jobs', t('set_jobs'), h('div', { class: 'card list' },
        h('div', { class: 'row' }, h('div', { class: 'row-text' }, h('b', {}, t('jobs_folder')), h('small', {}, t('jobs_folder_d'))),
          switchBtn(S.settings.folderLock === true, 'folder-lock', t('jobs_folder'))),
        h('div', { class: 'row col' }, h('div', { class: 'row-text' }, h('b', {}, t('jobs_per')), h('small', {}, t('jobs_per_d'))),
          h('div', { class: 'seg wide', role: 'radiogroup', 'aria-label': t('jobs_per') }, [1, 2, 3].map((n) => {
            const v = S.settings.jobsPerWorker; // never more than 3 (0, the old "no limit", runs 3 too)
            const cur = Number.isInteger(v) && v >= 1 ? Math.min(v, 3) : 3;
            return h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(cur === n), tabindex: cur === n ? '0' : '-1', 'data-act': 'jobs-per', 'data-n': String(n) }, n ? String(n) : t('jobs_any'));
          }))),
        ...[['handoffAtTokens', t('set_handoff_tokens')],
          ['wakeFreshAfterMin', t('set_wake_fresh')]].map(([key, label]) =>
          h('div', { class: 'row' }, h('label', { for: key }, label),
            h('input', { id: key, type: 'number', required: true, min: '1', step: '1', value: String(S.settings[key]) }),
            h('button', { type: 'button', 'data-act': 'session-setting', 'data-key': key }, t('save')))),
        // how long a background job may wait for a worker or its folder (0 = no limit)
        h('div', { class: 'row col' }, h('div', { class: 'row-text' }, h('b', {}, t('set_bgwait')), h('small', {}, t('bgwait_d'))),
          h('div', { class: 'seg wide', role: 'radiogroup', 'aria-label': t('set_bgwait') }, [0, 60, 240, 720].map((m) => {
            const v = Number(S.settings.backgroundMaxWaitMin) || 0;
            const on = [0, 60, 240, 720].includes(v) ? v === m : m === 0;
            return h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(on), tabindex: on ? '0' : '-1', 'data-act': 'bg-wait', 'data-n': String(m) }, m ? t('bgwait_h', m / 60) : t('bgwait_none'));
          }))))),
      // keep the Mac awake for parked jobs' wakes (macOS only: core/awake.js)
      S.platform === 'darwin' ? group('wake', t('set_wake'), h('div', { class: 'card list' },
        h('div', { class: 'row' }, h('div', { class: 'row-text' }, h('b', {}, t('wake_awake')), h('small', {}, t('wake_awake_d', Number(S.settings.preventSleepMinutes ?? 10)))),
          switchBtn(S.settings.preventSleepForWakes === true, 'prevent-sleep', t('wake_awake'))),
        S.settings.preventSleepForWakes === true ? h('div', { class: 'row col' }, h('div', { class: 'row-text' }, h('b', {}, t('wake_before'))),
          h('div', { class: 'seg wide', role: 'radiogroup', 'aria-label': t('wake_before') }, [5, 10, 15, 30].map((m) => {
            const on = Number(S.settings.preventSleepMinutes ?? 10) === m;
            return h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(on), tabindex: on ? '0' : '-1', 'data-act': 'sleep-min', 'data-n': String(m) }, t('min_n', m));
          }))) : null)) : null,
      group('presets', t('set_presets'), h('div', { class: 'card list rules' },
        h('p', { class: 'rules-d' }, t('presets_d')),
        (Array.isArray(S.settings.presets) ? S.settings.presets : []).map((p, i) => h('div', { class: 'rule-row', 'data-key': `preset:${p.id}` },
          h('span', { class: 'rule' }, h('b', {}, p.name), ' ', h('code', {}, p.id)),
          h('span', { class: 'badge' }, t(p.auto ? 'preset_auto' : 'preset_manual')),
          h('button', { class: 'btn sm', type: 'button', 'data-act': 'preset-edit', 'data-i': String(i) }, t('preset_edit')))),
        h('div', { class: 'rules-add' }, h('button', { class: 'btn sm', type: 'button', 'data-act': 'preset-edit', 'data-i': '-1' }, icon('plus', 'ic sm'), t('preset_add'))))),
      group('tools', t('set_tools'), ruleList('allowedTools', t('tools_d'), t('tools_none'), t('tools_add'))),
      group('never', t('set_never'), ruleList('deniedTools', t('never_d'), t('never_none'), t('never_add'))),
      S.canAutoStart ? group('startup', t('set_startup'), h('div', { class: 'card row' },
        h('div', { class: 'row-text' }, h('b', {}, t('set_startup')), h('small', {}, t('set_startup_d'))),
        switchBtn(S.settings.startAtLogin !== false, 'autostart', t('set_startup')))) : null,
      S.platform === 'darwin' ? group('panel', t('set_panel'), h('div', { class: 'card row' },
        h('div', { class: 'row-text' }, h('b', {}, t('set_pin')), h('small', {}, t('set_pin_d'))),
        switchBtn(!!S.settings.panelPinned, 'pin', t('set_pin')))) : null,
      group('conn', t('set_conn'), h('div', { class: 'card row' },
        h('div', { class: `row-text status ${S.connect.all ? 's-ready' : 's-off'}` }, h('i', { class: 'dot' }), h('span', {}, S.connect.all ? t('connected') : t('not_connected'))),
        S.connect.all ? h('button', { class: 'btn sm', type: 'button', 'data-act': 'disconnect' }, t('disconnect'))
          : h('button', { class: 'btn sm primary', type: 'button', 'data-act': 'connect', disabled: !S.accounts.length || undefined }, t('connect')))),
      group('about', t('about'), h('div', { class: 'card row' }, h('div', { class: 'row-text' }, h('small', {}, t('about_text'))),
        h('button', { class: 'link-btn', type: 'button', 'data-act': 'intro' }, t('replay_intro')))),
      group('danger', t('danger'), h('div', { class: 'card row danger' },
        h('div', { class: 'row-text' }, h('small', {}, t('remove_all_d'))),
        h('button', { class: 'btn sm danger', type: 'button', 'data-act': 'remove-all' }, t('remove_all')))))),
  ];
}

/* ---------- render ---------- */
let SHOWN = !document.hidden; // see setShown below
let shownByApp = true;
// While the panel is hidden (or the screen is locked) nothing is drawn: a render asked for meanwhile only marks the
// panel dirty, and it is drawn once, when the panel is shown again.
let queued = false;
function schedule() {
  if (!SHOWN) { S.dirty = true; return; }
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; render(); });
}
function render() {
  // A menu is anchored to a button in the panel: hold updates until it closes, then catch up.
  if (MENU || !SHOWN) { S.dirty = true; return; }
  S.dirty = false;
  patch($('#titlebar'), titlebar());
  patch($('#main'), mainView());
  patch($('#settings'), settingsView());
  const open = S.view === 'settings';
  $('#app').classList.toggle('settings-open', open);
  $('#main').inert = open;
  $('#settings').inert = !open;
  $('#settings').setAttribute('aria-labelledby', 'set-h');
  countUp();
}

function setTab(tab, focus) {
  if (tab === S.tab) return;
  const sc = $('#main-scroll');
  if (sc) S.scroll[S.tab] = sc.scrollTop;
  // the new panel fades in with a slight slide from the side it comes from
  S.tabAnim = reducedMotion() ? null : tab === 'accounts' ? 'right' : 'left';
  clearTimeout(setTab.timer);
  setTab.timer = setTimeout(() => { S.tabAnim = null; schedule(); }, 600);
  S.tab = tab;
  try { localStorage.setItem('relay.tab', tab); } catch { /* storage unavailable */ }
  render();
  if (sc) sc.scrollTop = S.scroll[tab] || 0;
  if (focus) $(`#tab-${tab}`)?.focus();
}
function openSettings() {
  S.view = 'settings';
  render();
  setTimeout(() => $('#settings [data-act="back"]')?.focus(), 30);
}
function closeSettings() {
  S.view = 'main';
  render();
  $('#titlebar [data-act="settings"]')?.focus();
}

/* ---------- menus (popover) ---------- */
// items: { label, hint?, checked?, danger?, run } or 'sep'. Arrow keys, Home/End, Enter/Space, Esc; focus goes back to the anchor.
let MENU = null;
function openMenu(anchor, items, label) {
  closeMenu(false);
  const els = [];
  const radio = items.some((it) => it !== 'sep' && it.checked !== undefined);
  const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label, tabindex: '-1' },
    items.map((it) => {
      if (it === 'sep') return h('div', { class: 'menu-sep', role: 'separator' });
      const el = h('button', {
        class: `menu-item ${it.danger ? 'danger' : ''}`, type: 'button', role: radio ? 'menuitemradio' : 'menuitem', tabindex: '-1',
        'aria-checked': radio ? String(!!it.checked) : null,
        onclick: () => { closeMenu(true); it.run(); },
      }, radio ? h('span', { class: 'menu-check' }, it.checked ? icon('check', 'ic xs') : null) : null,
      it.icon ? icon(it.icon, 'ic sm') : null,
      h('span', { class: 'menu-label' }, it.label), it.hint ? h('small', {}, it.hint) : null);
      els.push(el);
      return el;
    }));
  $('#layer').append(menu);
  // place under the anchor, flipped up when there is no room, kept inside the window
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw > 8 && r.left + mw > window.innerWidth - 8 ? r.right - mw : r.left));
  const below = r.bottom + 4 + mh <= window.innerHeight - 8;
  menu.style.left = `${left}px`;
  menu.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - mh)}px`;
  menu.style.transformOrigin = `${Math.round(r.left + r.width / 2 - left)}px ${below ? '0' : '100%'}`; // scales in from its button
  menu.classList.add(below ? 'from-top' : 'from-bottom');
  anchor.setAttribute('aria-expanded', 'true');
  MENU = { menu, anchor, els };
  const start = els.findIndex((e) => e.getAttribute('aria-checked') === 'true');
  (els[start < 0 ? 0 : start] || menu).focus();

  menu.addEventListener('keydown', (e) => {
    const i = els.indexOf(document.activeElement);
    const go = (n) => { e.preventDefault(); els[(n + els.length) % els.length].focus(); };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? els.length - 1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(els.length - 1);
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === 'Tab') { e.preventDefault(); closeMenu(true); }
  });
}
function closeMenu(returnFocus) {
  if (!MENU) return;
  const { menu, anchor } = MENU;
  MENU = null;
  menu.remove();
  anchor.setAttribute('aria-expanded', 'false');
  if (returnFocus && anchor.isConnected) anchor.focus();
  if (S.dirty) render();
}
document.addEventListener('pointerdown', (e) => { if (MENU && !MENU.menu.contains(e.target) && !MENU.anchor.contains(e.target)) closeMenu(false); }, true);
window.addEventListener('resize', () => closeMenu(false));
window.addEventListener('blur', () => closeMenu(false));
document.addEventListener('scroll', (e) => { if (MENU && !MENU.menu.contains(e.target)) closeMenu(false); }, true);

async function codexModelMenu(anchor, a, refresh = false) {
  let models = [];
  try { ({ models } = await api('/api/accounts/codex-models', { name: a.name, refresh })); }
  catch (e) { toast(e.message); }
  if (!anchor.isConnected) return;
  openMenu(anchor, [
    ...[...new Set([a.model, ...models].filter(Boolean))].map((model) => ({
      label: model, checked: model === a.model, run: guard(() => api('/api/accounts/model', { name: a.name, model })),
    })),
    { label: t('model_custom'), run: () => openModelDialog(a) },
    { label: t('codex_refresh'), run: guard(() => codexModelMenu(anchor, a, true)) },
  ], t('model_label'));
}
function modelMenu(anchor, a) {
  if (isCodex(a)) return codexModelMenu(anchor, a);
  const pick = (model) => guard(() => api('/api/accounts/model', { name: a.name, model }));
  const custom = a.model && !MODEL_CHOICES.includes(a.model);
  openMenu(anchor, [
    { label: t('model_default'), checked: !a.model, run: pick('') },
    ...MODEL_CHOICES.map((m) => ({ label: t(`model_${m}`), hint: t(`model_${m}_d`), checked: a.model === m, run: pick(m) })),
    custom ? { label: a.model, checked: true, run: () => {} } : null,
    'sep',
    { label: t('model_custom'), checked: false, run: () => openModelDialog(a) },
  ].filter(Boolean), t('model_label'));
}
function effortOptions(provider) {
  return [['', t('effort_default')], ...S.effortLevels[provider].map((level) => [level, level])];
}
function effortMenu(anchor, a) {
  openMenu(anchor, effortOptions(a.provider).map(([effort, label]) => ({
    label, hint: effort === 'xhigh' ? t('effort_xhigh') : '', checked: (a.effort || '') === effort,
    run: guard(() => api('/api/accounts/effort', { name: a.name, effort })),
  })), t('f_effort'));
}
function moreMenu(anchor, a) {
  const codex = isCodex(a); // never the leader, and no Claude sign-in in its folder
  openMenu(anchor, [
    a.desktop || codex ? null : { label: t('set_leader'), icon: 'monitor', run: guard(() => api('/api/accounts/desktop', { name: a.name })) },
    { label: t('refresh_usage'), icon: 'refresh', run: guard(() => { S.manual[a.name] = Date.now(); schedule(); return api('/api/usage/refresh', { name: a.name }); }) },
    codex ? null : { label: t('signin_again'), icon: 'login', run: guard(() => api('/api/accounts/login', { name: a.name })) },
    ...(codex && !codexNeedsSignIn(a) ? [
      { label: t('signin_again'), icon: 'login', run: guard(() => codexSignIn(a.name, false)) },
      { label: t('codex_device'), icon: 'login', run: guard(() => codexSignIn(a.name, true)) },
    ] : []),
    !a.worker || codex ? null : { label: t('check_health'), icon: 'check', run: guard(() => api('/api/health', { name: a.name })) },
    'sep',
    { label: t('remove'), icon: 'trash', danger: true, run: guard(() => removeAccount(a)) },
  ].filter(Boolean), t('more_actions', a.label));
}

/* ---------- sheets (dialogs) ---------- */
let sheetId = 0;
function sheet(build) {
  const prev = document.activeElement;
  const d = h('dialog', { class: 'sheet' });
  d.addEventListener('close', () => {
    d.remove();
    if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus();
  });
  document.body.append(d);
  build(d);
  const title = d.querySelector('h2');
  if (title) { title.id = title.id || `sheet-h${++sheetId}`; d.setAttribute('aria-labelledby', title.id); }
  d.showModal();
  return d;
}
const actions = (...btns) => h('div', { class: 'sheet-actions' }, btns);
const btn = (label, onclick, cls = '') => h('button', { class: `btn ${cls}`, type: 'button', onclick }, label);
function confirmSheet(title, message, okLabel, { danger = false } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    sheet((d) => {
      d.addEventListener('close', () => resolve(ok));
      const yes = btn(okLabel, () => { ok = true; d.close(); }, danger ? 'danger-fill' : 'primary');
      d.append(h('h2', {}, title), h('p', {}, message), actions(btn(t('cancel'), () => d.close()), yes));
      setTimeout(() => yes.focus(), 30);
    });
  });
}
// A signed-in Codex account answers 409: starting a sign-in discards its login at once, so ask before forcing it.
async function codexSignIn(name, deviceAuth) {
  const body = { name, deviceAuth, source: 'panel' };
  try { return await api('/api/accounts/codex-login', body); } catch (e) {
    if (e.code !== 'already_signed_in') throw e;
    const a = acctOf(name);
    if (!(await confirmSheet(t('codex_resign_title'), t('codex_resign_body', a?.label || name), t('signin_again'), { danger: true }))) return null;
    return api('/api/accounts/codex-login', { ...body, force: true });
  }
}
async function removeAccount(a) {
  if (await confirmSheet(t('confirm_remove_title'), t('confirm_remove', a.label), t('remove'), { danger: true })) await api('/api/accounts/remove', { name: a.name });
}
function inputSheet({ title, sub, label, type = 'text', placeholder = '', value = '', hint, submit, okLabel }) {
  sheet((d) => {
    const id = `in${++sheetId}`;
    const input = h('input', { type, id, placeholder, autocomplete: 'off', spellcheck: 'false', value });
    const go = guard(async () => { await submit(input.value); d.close(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } });
    d.append(h('h2', {}, title), sub ? h('p', {}, sub) : null, h('label', { class: 'field-label', for: id }, label), input, hint ? h('p', { class: 'tip' }, hint) : null,
      actions(btn(t('cancel'), () => d.close()), btn(okLabel || t('continue'), go, 'primary')));
    setTimeout(() => input.focus(), 30);
  });
}
function openAddDialog(prefill) {
  inputSheet({
    title: t('add_title'), sub: t('add_sub'), label: t('email'), type: 'email', placeholder: 'you@example.com',
    value: typeof prefill === 'string' ? prefill : '', hint: t('email_hint'), submit: (email) => api('/api/accounts', { email }),
  });
}
function openModelDialog(a) {
  inputSheet({
    title: t('model_custom_title'), sub: isCodex(a) ? '' : t('model_custom_sub'), label: t('model_label'), placeholder: isCodex(a) ? '' : 'claude-haiku-5-5',
    value: a.model || '', okLabel: t('save'), submit: (model) => api('/api/accounts/model', { name: a.name, model, other: true }),
  });
}
// Edit (i >= 0) or add (i = -1) a task preset; Delete removes it. Saved through the settings API, which checks it.
function presetSheet(i) {
  const list = Array.isArray(S.settings.presets) ? S.settings.presets : [];
  const cur = i >= 0 ? list[i] : { id: '', name: '', text: '', keywords: [], auto: true };
  sheet((d) => {
    const field = (label, el) => { const id = `pf${++sheetId}`; el.id = id; return [h('label', { class: 'field-label', for: id }, label), el]; };
    const idIn = h('input', { type: 'text', value: cur.id, placeholder: 'security', autocomplete: 'off', spellcheck: 'false' });
    const nameIn = h('input', { type: 'text', value: cur.name, placeholder: 'Security research', autocomplete: 'off' });
    const textIn = h('textarea', { rows: '9', spellcheck: 'false' });
    textIn.value = cur.text;
    const kwIn = h('input', { type: 'text', value: (cur.keywords || []).join(', '), autocomplete: 'off', spellcheck: 'false' });
    const auto = h('input', { type: 'checkbox' });
    auto.checked = cur.auto !== false;
    const save = guard(async () => {
      const next = { ...cur, id: idIn.value, name: nameIn.value, text: textIn.value, keywords: kwIn.value.split(','), auto: auto.checked }; // keeps fields the sheet does not edit (projects)
      const all = i >= 0 ? list.map((p, k) => (k === i ? next : p)) : [...list, next];
      S.settings = await api('/api/settings', { presets: all });
      d.close();
      render();
    });
    const del = guard(async () => {
      S.settings = await api('/api/settings', { presets: list.filter((_, k) => k !== i) });
      d.close();
      render();
    });
    d.classList.add('wide');
    d.append(h('h2', {}, t('preset_title')),
      ...field(t('preset_id'), idIn), ...field(t('preset_name'), nameIn), ...field(t('preset_text'), textIn), ...field(t('preset_kw'), kwIn),
      h('label', { class: 'check' }, auto, h('span', {}, t('preset_auto_label'))),
      actions(i >= 0 ? btn(t('preset_delete'), del, 'danger') : null, btn(t('cancel'), () => d.close()), btn(t('save'), save, 'primary')));
  });
}

// "Dispatch a job": starts a background job exactly like relay_start (the server runs the same checks; a refusal is
// shown in the dialog). The job then shows under Activity and any Claude window collects it with relay_poll (cwd).
const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
async function dispatchSheet() {
  let folders = [];
  try { folders = (await api('/api/projects', {})).folders || []; } catch { /* type it */ }
  sheet((d) => {
    d.classList.add('wide', 'dispatch');
    const field = (label, el, ...extra) => { el.id = el.id || `df${++sheetId}`; return h('div', { class: 'field' }, h('label', { class: 'field-label', for: el.id }, label), el, ...extra); };
    const select = (opts, value = '') => { const el = h('select', {}, opts.map(([v, l]) => h('option', { value: v }, l))); el.value = value; return el; };
    const task = h('textarea', { rows: '6', placeholder: t('f_task_ph'), spellcheck: 'false' });
    const cwd = h('input', { type: 'text', value: folders[0] || '', placeholder: '/path/to/project', autocomplete: 'off', spellcheck: 'false' });
    const recent = folders.length > 1 ? select([['', t('f_recent')], ...folders.map((f) => [f, f])]) : null;
    const choose = S.canPickFolder ? btn(t('f_choose'), guard(async () => { const r = await api('/api/pick-folder', {}); if (r.cwd) { cwd.value = r.cwd; info(); } })) : null;
    const threads = h('datalist', { id: `dl-th${++sheetId}` });
    const thread = h('input', { type: 'text', list: threads.id, autocomplete: 'off', spellcheck: 'false', placeholder: 'auth-refactor' });
    const title = h('input', { type: 'text', autocomplete: 'off', maxlength: '60' });
    const hasCodex = S.accounts.some((a) => isCodex(a) && a.worker && a.status !== 'login');
    const agent = select([['claude', 'Claude'], ...(hasCodex ? [['codex', 'Codex']] : [])], 'claude');
    const models = h('datalist', { id: `dl-m${++sheetId}` }, MODELS.map((m) => h('option', { value: m })));
    const model = h('input', { type: 'text', list: models.id, autocomplete: 'off', spellcheck: 'false', placeholder: t('model_default') });
    const effort = h('select', {});
    const ro = h('input', { type: 'checkbox' });
    const scope = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'src/auth, docs' });
    const scopeHint = h('p', { class: 'tip', hidden: true }, t('f_scope_req'));
    const cwdHint = h('p', { class: 'tip warn', hidden: true }, t('folder_missing'));
    const prio = select([['normal', t('prio_normal')], ['high', t('prio_high')], ['low', t('prio_low')]], 'normal');
    const target = h('select', {});
    const fillAgentOptions = () => {
      const level = effort.value;
      const options = effortOptions(agent.value);
      effort.replaceChildren(...options.map(([v, label]) => h('option', { value: v }, label)));
      effort.value = options.some(([v]) => v === level) ? level : '';
      const keep = target.value;
      const who = S.accounts.filter((a) => a.worker && a.status !== 'login' && (a.provider || 'claude') === agent.value);
      target.replaceChildren(h('option', { value: '' }, t('target_auto')), ...who.map((a) => h('option', { value: a.name }, a.desktop ? t('target_leader', a.label) : a.label)));
      target.value = who.some((a) => a.name === keep) ? keep : '';
    };
    fillAgentOptions();
    agent.addEventListener('change', () => { fillAgentOptions(); if (agent.value === 'codex') ro.checked = true; ro.disabled = agent.value === 'codex'; syncScope(); });
    let requireScope = false;
    const syncScope = () => { scopeHint.hidden = !requireScope || ro.checked; };
    ro.addEventListener('change', syncScope);
    let seq = 0;
    const info = async () => {
      const n = ++seq;
      const v = cwd.value.trim();
      if (!v) { cwdHint.hidden = true; return; }
      try {
        const r = await api('/api/project-info', { cwd: v });
        if (n !== seq) return;
        cwdHint.hidden = !!r.exists;
        requireScope = !!r.requireScope;
        threads.replaceChildren(...(r.threads || []).map((x) => h('option', { value: x })));
        syncScope();
      } catch { /* checked again on submit */ }
    };
    let timer = 0;
    cwd.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(info, 300); });
    recent?.addEventListener('change', () => { if (recent.value) { cwd.value = recent.value; recent.value = ''; info(); } });
    info();
    const err = h('p', { class: 'form-err selectable', role: 'alert', hidden: true });
    const goBtn = btn(t('dispatch_go'), null, 'primary');
    const go = async () => {
      err.hidden = true;
      goBtn.disabled = true;
      try {
        const r = await api('/api/jobs/start', {
          task: task.value, cwd: cwd.value.trim(), thread: thread.value.trim(), title: title.value.trim(), agent: agent.value, model: model.value.trim(), effort: effort.value,
          read_only: ro.checked, scope: scope.value, priority: prio.value, account: target.value,
        });
        d.close();
        toast(t('dispatched', r.id));
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      } finally { goBtn.disabled = false; }
    };
    goBtn.addEventListener('click', go);
    d.append(h('h2', {}, t('dispatch_title')), h('p', {}, t('dispatch_sub')),
      field(t('f_task'), task),
      field(t('f_cwd'), cwd, h('div', { class: 'cwd-acts' }, recent, choose), cwdHint),
      h('div', { class: 'form-grid' },
        field(t('f_thread'), thread, threads), field(t('f_title'), title),
        field(t('f_agent'), agent), field(t('f_target'), target),
        field(t('f_model'), model, models), field(t('f_effort'), effort),
        field(t('f_prio'), prio), field(t('f_scope'), scope)),
      scopeHint,
      h('label', { class: 'check' }, ro, h('span', {}, t('f_ro'))),
      h('p', { class: 'tip' }, t('f_thread_hint')),
      err,
      actions(btn(t('cancel'), () => d.close()), goBtn));
    setTimeout(() => task.focus(), 30);
  });
}
// A manual progress check's full report (the job's latest report), opened from a worker card.
async function checkReportSheet(id) {
  const r = await api('/api/jobs/report', { id });
  const mc = (r.manualChecks || []).slice(-1)[0] || null;
  sheet((d) => {
    d.classList.add('wide');
    d.append(h('h2', {}, `${t('check_title')} · ${r.title || r.project}`),
      mc && mc.short ? h('p', { class: 'selectable' }, mc.short) : null,
      h('pre', { class: 'report selectable' }, r.report || '—'),
      actions(btn(t('close'), () => d.close(), 'primary')));
  });
}

// Taking Relay out of Claude Code keeps the saved sign-ins unless the box is ticked: they are the one thing
// that costs a browser login each to get back.
function openRemoveAll() {
  sheet((d) => {
    const box = h('input', { type: 'checkbox', id: 'rmlogins' });
    const go = guard(async () => {
      const logins = box.checked;
      await api('/api/remove-all', { logins });
      d.close();
      document.body.replaceChildren(h('div', { class: 'app' },
        h('header', { class: 'titlebar' }, h('div', { class: 'brand' }, markSvg(), h('span', {}, t('app')))),
        h('div', { class: 'gone' }, markSvg(), h('p', {}, t(logins ? 'removed_done' : 'removed_kept')))));
    });
    d.append(h('h2', {}, t('remove_all_title')), h('p', {}, t('remove_all_confirm')),
      h('label', { class: 'check' }, box, h('span', {}, t('remove_logins'))),
      actions(btn(t('cancel'), () => d.close()), btn(t('remove'), go, 'danger-fill')));
  });
}

let loginDlg = null;
function renderLogin() {
  const L = S.login;
  if (!L) { loginDlg?.close(); loginDlg = null; return; }
  if (!loginDlg) {
    loginDlg = sheet(() => {});
    loginDlg.addEventListener('close', () => {
      const was = loginDlg; loginDlg = null;
      if (was && S.login && !['done', 'failed'].includes(S.login.status)) api('/api/login/cancel', {}).catch(() => {});
      else if (S.login) S.login = null;
    });
  }
  const d = loginDlg;
  d.replaceChildren();
  const id = `sheet-h${++sheetId}`;
  d.setAttribute('aria-labelledby', id);
  const cancel = btn(t('cancel'), () => d.close());
  if (L.status === 'done') {
    d.append(h('div', { class: 'stage' }, h('span', { class: 'big ok' }, icon('check')), h('h2', { id }, t('login_done'))));
  } else if (L.status === 'failed') {
    d.append(h('h2', { id }, t('login_failed')), h('p', { class: 'selectable' }, L.message || ''),
      actions(btn(t('close'), () => d.close()), btn(t('try_again'), guard(() => api('/api/accounts/login', { name: L.account })), 'primary')));
  } else if (L.status === 'need-code') {
    const input = h('input', { type: 'text', id: 'cd', autocomplete: 'off', spellcheck: 'false' });
    const send = guard(async () => { await api('/api/login/code', { code: input.value }); input.value = ''; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(); } });
    d.append(h('h2', { id }, t('code_title')), h('p', {}, t('code_sub')), h('label', { class: 'field-label', for: 'cd' }, t('code_label')), input,
      actions(cancel, btn(t('submit'), send, 'primary')));
    setTimeout(() => input.focus(), 30);
  } else {
    const waiting = L.status === 'waiting';
    d.append(h('h2', { id }, t('login_title')),
      h('div', { class: 'stage' }, h('span', { class: 'spin' }), h('p', {}, waiting ? t('login_waiting', L.label) : t('login_starting'))),
      waiting && L.opened === 'default' ? h('p', { class: 'tip' }, t('login_tip')) : null,
      actions(cancel,
        waiting ? btn(t('open_again'), guard(() => api('/api/login/reopen', {}))) : null,
        waiting ? btn(t('copy_link'), () => navigator.clipboard?.writeText(L.url).then(() => toast(t('copied')))) : null));
  }
}

/* ---------- actions (delegated) ---------- */
const nameOf = (el) => acctOf(el.dataset.name);
const ACT = {
  'task-toggle': el => {
    const id = el.dataset.id;
    if (taskOpen.has(id)) taskOpen.delete(id); else taskOpen.add(id);
    schedule();
  },
  'task-filter': el => { taskFilter = taskFilter === el.dataset.id ? '' : el.dataset.id; schedule(); },
  'task-copy': guard(async el => { await navigator.clipboard.writeText(el.dataset.id); toast(t('copied')); }),
  'task-resolve': guard(async el => {
    await api('/api/tasks/resolve', { owner: el.dataset.owner, id: el.dataset.id });
    if (SHOWN) await refreshState();
  }),
  'task-doc': el => taskSheet({ owner: el.dataset.owner, jobId: el.dataset.id }),
  tab: (el) => setTab(el.dataset.tab),
  settings: () => (S.view === 'settings' ? closeSettings() : openSettings()),
  back: () => closeSettings(),
  add: (el) => openAddDialog(el.dataset.email || ''),
  import: guard(() => api('/api/accounts/import-current', {})),
  leader: guard((el) => api('/api/accounts/desktop', { name: el.dataset.name })),
  'codex-signin': guard((el) => codexSignIn(el.dataset.name, false)),
  'codex-device': guard((el) => codexSignIn(el.dataset.name, true)),
  'codex-cancel': guard((el) => api('/api/accounts/codex-login', { name: el.dataset.name, cancel: true, source: 'panel' })),
  signin: guard((el) => api('/api/accounts/login', { name: el.dataset.name })),
  refresh: guard(() => { const now = Date.now(); S.accounts.forEach((a) => { S.manual[a.name] = now; }); schedule(); return api('/api/usage/refresh', {}); }),
  intro: () => startIntro(),
  stop: guard((el) => api('/api/takeover/stop', { id: el.dataset.id })),
  model: (el) => { const a = nameOf(el); if (MENU?.anchor === el) closeMenu(true); else if (a) modelMenu(el, a); },
  effort: (el) => { const a = nameOf(el); if (MENU?.anchor === el) closeMenu(true); else if (a) effortMenu(el, a); },
  more: (el) => { const a = nameOf(el); if (MENU?.anchor === el) closeMenu(true); else if (a) moreMenu(el, a); },
  'setup-autostart': () => { S.autoStart = !autoStartChoice(); render(); },
  connect: guard(async () => {
    if (S.canAutoStart && S.view !== 'settings') S.settings = await api('/api/settings', { startAtLogin: autoStartChoice() });
    S.connect = await api('/api/connect', {});
    render();
  }),
  disconnect: guard(async () => { S.connect = await api('/api/disconnect', {}); render(); }),
  autostart: guard(async () => { S.settings = await api('/api/settings', { startAtLogin: S.settings.startAtLogin === false }); render(); }),
  'rule-add': (el) => {
    const key = el.dataset.list === 'deniedTools' ? 'deniedTools' : 'allowedTools';
    const never = key === 'deniedTools';
    inputSheet({
      title: t(never ? 'never_add_title' : 'tools_add_title'), sub: t('tools_add_sub'), label: t('tools_label'),
      placeholder: never ? 'Bash(git push *)' : 'Bash(npm test)', hint: t(never ? 'never_hint' : 'tools_hint'), okLabel: t('save'),
      submit: async (rule) => { S.settings = await api('/api/settings', { [key]: [...(S.settings[key] || []), rule] }); render(); },
    });
  },
  'rule-remove': guard(async (el) => {
    const key = el.dataset.list === 'deniedTools' ? 'deniedTools' : 'allowedTools';
    const rules = [...(S.settings[key] || [])];
    rules.splice(Number(el.dataset.i), 1);
    S.settings = await api('/api/settings', { [key]: rules });
    render();
  }),
  'preset-edit': (el) => presetSheet(Number(el.dataset.i)),
  'folder-lock': guard(async () => { S.settings = await api('/api/settings', { folderLock: S.settings.folderLock !== true }); render(); }),
  'leader-add': guard(async () => {
    S.leaders = await api('/api/leaders/add', { name: $('#leader-name').value, provider: $('#leader-provider').value });
    render();
  }),
  'leader-remove': guard(async el => {
    S.leaders = await api('/api/leaders/remove', { name: el.dataset.name });
    S.inboxName = S.jobsName = ''; render();
  }),
  'leader-inbox': guard(async el => {
    S.inboxMessages = await api('/api/leaders/inbox', { name: el.dataset.name });
    S.inboxName = el.dataset.name; render();
  }),
  'leader-jobs': el => { S.jobsName = el.dataset.name; render(); },
  'session-setting': guard(async (el) => {
    const key = el.dataset.key;
    const field = document.getElementById(key);
    if (!field.reportValidity()) return;
    S.settings = await api('/api/settings', { [key]: field.valueAsNumber });
    render();
  }),
  'jobs-per': guard(async (el) => { S.settings = await api('/api/settings', { jobsPerWorker: Number(el.dataset.n) }); render(); }),
  pin: guard(async () => { S.settings = await api('/api/settings', { panelPinned: !S.settings.panelPinned }); render(); }),
  perm: guard(async (el) => {
    const before = S.settings;
    S.settings = { ...S.settings, permissionMode: el.dataset.mode };
    render();
    try { S.settings = await api('/api/settings', { permissionMode: el.dataset.mode }); } catch (e) { S.settings = before; render(); throw e; }
  }),
  lang: guard(async (el) => {
    const l = el.dataset.lang;
    if (l === LANG) return;
    const before = S.settings;
    S.settings = { ...S.settings, language: l };
    setLang(l);
    render();
    try { S.settings = await api('/api/settings', { language: l }); } catch (e) { S.settings = before; setLang(before.language); render(); throw e; }
  }),
  'remove-all': () => openRemoveAll(),
  'takes-jobs': guard(async (el) => { const a = nameOf(el); if (a) await api('/api/accounts/takes-jobs', { name: a.name, on: !(a.desktop ? a.takesJobs : a.acceptsJobs) }); }),
  'takes-code-jobs': guard(async (el) => { const a = nameOf(el); if (a) await api('/api/accounts/takes-code-jobs', { name: a.name, on: a.acceptsWriteJobs === false }); }),
  tier: guard(async (el) => {
    const a = nameOf(el);
    const n = Number(el.dataset.n);
    if (!a || a.tier === n) return;
    a.tier = n; // shown at once; the server's answer follows through the 'accounts' event
    render();
    await api('/api/accounts/tier', { name: a.name, tier: n });
  }),
  'max-jobs': guard(async (el) => {
    const a = nameOf(el);
    const n = Number(el.dataset.n);
    if (!a || !Number.isInteger(n) || n < 1 || n > MAX_JOBS || a.maxJobsEff === n) return;
    a.maxJobs = n; // shown at once; the server's answer follows through the 'accounts' event
    a.maxJobsEff = n;
    render();
    await api('/api/accounts/max-jobs', { name: a.name, maxJobs: n });
  }),
  'check-progress': guard(async (el) => {
    const a = nameOf(el);
    if (!a) return;
    const r = await api('/api/accounts/check-progress', { name: a.name });
    if (r.none) toast(t('check_none', a.label));
    else if (r.woken.length) toast(t('check_started', r.woken.length));
    for (const f of r.failed || []) toast(`${f.id}: ${f.why}`);
  }),
  'check-report': guard((el) => checkReportSheet(el.dataset.id)),
  dispatch: guard(() => dispatchSheet()),
  'bg-wait': guard(async (el) => { S.settings = await api('/api/settings', { backgroundMaxWaitMin: Number(el.dataset.n) }); render(); }),
  'prevent-sleep': guard(async () => { S.settings = await api('/api/settings', { preventSleepForWakes: S.settings.preventSleepForWakes !== true }); render(); }),
  'sleep-min': guard(async (el) => { S.settings = await api('/api/settings', { preventSleepMinutes: Number(el.dataset.n) }); render(); }),
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled || !el.closest('#app')) return;
  ACT[el.dataset.act]?.(el, e);
});
// Arrow keys inside tab lists and radio groups move the selection, as in native controls.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !MENU && !document.querySelector('dialog[open]') && S.view === 'settings') { e.preventDefault(); closeSettings(); return; }
  const el = e.target.closest && e.target.closest('[role="tab"], [role="radio"]');
  if (!el || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const group = el.closest('[role="tablist"], [role="radiogroup"]');
  const all = [...group.querySelectorAll(`[role="${el.getAttribute('role')}"]`)];
  const i = all.indexOf(el);
  const n = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (i + (['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1) + all.length) % all.length;
  e.preventDefault();
  const target = all[n];
  if (target.getAttribute('role') === 'tab') { setTab(target.dataset.tab, true); return; }
  target.click();
  target.focus();
});

/* ---------- boot ---------- */
function applyState(s) {
  Object.assign(S, {
    taskOverviews: s.taskOverviews || [], leaders: s.leaders || [], leaderJobs: s.leaderJobs || [], accounts: s.accounts, jobs: s.jobs, runs: s.runs || [], recent: s.recent || [], connect: s.connect, leader: s.leader, desktop: s.desktop || S.desktop,
    cli: s.cli || S.cli, settings: s.settings || {}, login: s.login, claudeProblem: s.claudeProblem, canAutoStart: s.canAutoStart, conflicts: s.conflicts || [],
    platform: s.platform || S.platform, canPickFolder: !!s.canPickFolder, effortLevels: s.effortLevels,
  });
  setLang(S.settings.language);
}
const NOTICES = ['done', 'failed', 'needs-login', 'leader'];

// What the panel draws from the server's data. An event or a poll that brings the same data draws nothing.
let dataSig = '';
function dataChanged() {
  const sig = JSON.stringify([S.taskOverviews, S.leaders, S.leaderJobs, S.accounts, S.jobs, S.runs, S.recent, S.connect, S.leader, S.desktop, S.cli, S.settings, S.claudeProblem, S.conflicts, S.canAutoStart, S.platform, S.canPickFolder]);
  if (sig === dataSig) return false;
  dataSig = sig;
  return true;
}

// Visible or not: told by the app (window.relayShown, on show / hide / screen lock) and by the page's own visibility
// (a browser tab in `node src/dev.js --demo`). Hidden: no event stream, no polling, no ticking, no drawing.
let es = null;
let pollTimer = 0;
let tickTimer = 0;
let fastUntil = 0; // shortly after you click or type, the state is polled every 2 s instead of every 10 s
const POLL_MS = 10000;
const POLL_FAST_MS = 2000;
const FAST_FOR_MS = 10000;

function onEvent(m) {
  const ev = JSON.parse(m.data);
  if (ev.type === 'jobs') { S.jobs = ev.jobs; if (ev.accounts) S.accounts = ev.accounts; }
  else if (ev.type === 'accounts') { S.accounts = ev.accounts; if (ev.leader !== undefined) S.leader = ev.leader; if (ev.desktop) S.desktop = ev.desktop; }
  else if (ev.type === 'usage') S.accounts = ev.accounts;
  else if (ev.type === 'runs') { S.runs = ev.runs; if (ev.recent) S.recent = ev.recent; if (ev.accounts) S.accounts = ev.accounts; }
  else if (ev.type === 'connect') S.connect = ev.connect;
  else if (ev.type === 'login') { S.login = ev.login; renderLogin(); return; }
  else if (ev.type === 'notify') {
    const n = ev.notice;
    if (n.kind === 'job' && n.check) { toast(t('n_check', n)); return; } // a manual progress check ended
    if (n.kind === 'job' && n.alert) { toast(t('n_alert', n)); return; } // a parked job needs action
    if (NOTICES.includes(n.kind)) toast(t(`n_${n.kind.replace('-', '_')}`, { ...n, job: n.job && { ...n.job, account: n.job.account && labelOf(n.job.account) }, origin: n.origin ? labelOf(n.origin) : '', to: labelOf(n.to), account: labelOf(n.account) }));
    return;
  } else return;
  if (dataChanged()) schedule(); // bursts of events become one render per frame
}
async function refreshState() {
  try {
    applyState(await api('/api/state'));
    if (dataChanged() || S.dirty) schedule();
    renderLogin();
  } catch { /* server gone */ }
}
function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!SHOWN) return;
    await refreshState(); // accounts added from the terminal, recharge rings
    if (SHOWN) poll();
  }, Date.now() < fastUntil ? POLL_FAST_MS : POLL_MS);
}
function tick() {
  document.querySelectorAll('[data-cd]').forEach((el) => { el.textContent = fmtCountdown(Number(el.dataset.cd)); });
  document.querySelectorAll('[data-age]').forEach((el) => { el.textContent = fmtAge(Number(el.dataset.age)); });
}
function setShown(v) {
  if (v === SHOWN) return;
  SHOWN = v;
  if (!v) {
    if (es) { es.close(); es = null; }
    clearTimeout(pollTimer);
    clearInterval(tickTimer);
    return;
  }
  es = new EventSource('/api/events');
  es.onmessage = onEvent;
  es.addEventListener('open', refreshState); // also after a reconnect: whatever was missed meanwhile
  tick();
  tickTimer = setInterval(tick, 1000);
  poll();
  if (S.dirty) schedule();
}
const updateShown = () => setShown(shownByApp && !document.hidden);
window.relayShown = (v) => { shownByApp = !!v; updateShown(); };
document.addEventListener('visibilitychange', updateShown);
const hurry = () => {
  const was = Date.now() < fastUntil;
  fastUntil = Date.now() + FAST_FOR_MS;
  if (!was && SHOWN) poll();
};
document.addEventListener('pointerdown', hurry, true);
document.addEventListener('keydown', hurry, true);

async function boot() {
  applyState(await api('/api/state'));
  dataChanged();
  const shown = SHOWN;
  SHOWN = true; // the first frame is drawn even when the app starts hidden: showing the panel is then instant
  render();
  renderLogin();
  SHOWN = false;
  setShown(shown && shownByApp);
}
boot().catch((e) => { document.body.textContent = t('unreachable', e.message); });
