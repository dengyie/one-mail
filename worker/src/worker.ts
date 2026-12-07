import { Context, Hono } from 'hono'
import { cors } from 'hono/cors';
import { Jwt } from 'hono/utils/jwt'
import { verifyActiveAddressBearer } from './core/auth'
import { isActiveUser } from './core/user_identity'

import { api as commonApi } from './commom_api';
import { api as openAuthApi } from './open_api/auth';
import { api as mailsApi } from './mails_api'
import { api as userApi } from './user_api';
import { api as adminApi } from './admin_api';
import { api as apiSendMail } from './mails_api/send_mail_api'
import { api as telegramApi } from './telegram_api'
import unifiedApi from './unified'

import i18n from './i18n';
import { email } from './email';
import { scheduled } from './scheduled';
import { getPasswords, getBooleanValue, getDomains, checkIsAdmin } from './utils';
import { checkAccessControl } from './ip_blacklist';
import { recordAdminFailure, clearAdminFailures, decideAdminAuth, getAdminFailCount } from './unified/admin_lockout';

import { resolveCorsOrigin } from './cors_policy';
import shardApi from './unified/shard_routes.ts';
import { attachD1Quota, beginHourlyReadScope, endHourlyReadScope, flushD1Quota, isShardMode, maybeFlushD1Quota } from './core/d1_quota.ts';
import { commonGetUserRole } from './common';
import { handleApiError } from "./core/http_error.ts";
import { PasskeyChallengeDurableObject } from './user_api/passkey_challenge_do.ts';
import { D1QuotaCoordinatorDurableObject } from './core/d1_quota_coordinator_do.ts';
import { FleetRegistryDurableObject } from './fleet/registry_do.ts';
import fleetApi from './fleet/routes.ts';
import { deployedFleetMode } from './fleet/mode.ts';

export { PasskeyChallengeDurableObject, D1QuotaCoordinatorDurableObject, FleetRegistryDurableObject };

const API_PATHS = [
	"/api/",
	"/open_api/",
	"/user_api/",
	"/admin/",
	"/telegram/",
	"/external/",
];

const app = new Hono<HonoCustomType>()
// Restrict browser credentials to the deployed UI. External integrations use
// explicit API credentials and do not need a wildcard browser origin.
app.use('/*', cors({
	origin: (origin, c) => resolveCorsOrigin(origin, c.env.FRONTEND_URL),
	allowHeaders: [
		'Content-Type', 'Authorization', 'x-user-token', 'x-user-access-token',
			'x-custom-auth', 'x-admin-auth', 'x-lang', 'x-fingerprint', 'x-idempotency-key',
			'x-one-mail-client', 'x-one-mail-name', 'x-one-mail-mime-type',
		],
	allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
	exposeHeaders: ['Content-Disposition'],
}));
// error handler
app.onError(handleApiError);
// global middlewares
app.use('/*', async (c, next) => {

	// check if the request is for static files (never intercept /health_check)
	if (
		c.env.ASSETS
		&& c.req.path !== "/health_check"
		&& !API_PATHS.some(path => c.req.path.startsWith(path))
	) {
		const url = new URL(c.req.raw.url);
		if (!url.pathname.includes('.')) {
			url.pathname = ""
		}
		return c.env.ASSETS.fetch(url);
	}

	// save language in context
	const lang = c.req.raw.headers.get("x-lang");
	if (lang) { c.set("lang", lang); }
	const msgs = i18n.getMessages(lang || c.env.DEFAULT_LANG);

	// check header x-custom-auth
	const passwords = getPasswords(c);
	if (!c.req.path.startsWith("/open_api") && !c.req.path.startsWith("/telegram/") && passwords && passwords.length > 0) {
		const auth = c.req.raw.headers.get("x-custom-auth");
		if (!auth || !passwords.includes(auth)) {
			return c.text(msgs.CustomAuthPasswordMsg, 401)
		}
	}

	// rate limit for specific endpoints
	if (
		c.req.path.startsWith("/api/new_address")
		|| c.req.path.startsWith("/api/send_mail")
		|| c.req.path.startsWith("/api/outbound_attachments")
		|| c.req.path.startsWith("/external/api/send_mail")
		|| c.req.path.startsWith("/user_api/register")
		|| c.req.path.startsWith("/user_api/login")
		|| c.req.path.startsWith("/user_api/verify_code")
		|| c.req.path.startsWith("/user_api/passkey/authenticate_")
		|| c.req.path.startsWith("/api/address_login")
		|| c.req.path.startsWith("/open_api/site_login")
	) {
		const reqIp = c.req.raw.headers.get("cf-connecting-ip")
		const fingerprint = c.req.raw.headers.get("x-fingerprint")
		// Key strictly on client IP when present so rotating x-fingerprint cannot bypass IP limits.
		const rateKey = reqIp ? `ip:${reqIp}` : (fingerprint ? `fp:${fingerprint.slice(0, 128)}` : "")
		if (rateKey && c.env.RATE_LIMITER) {
			const { success } = await c.env.RATE_LIMITER.limit(
				{ key: `${c.req.path}|${rateKey}` }
			)
			if (!success) {
				return c.text("Rate limit exceeded", 429)
			}
		}

		// Check access control (blacklist and daily limit)
		const accessControlResponse = await checkAccessControl(c);
		if (accessControlResponse) {
			return accessControlResponse;
		}
	}
	// webhook check
	if (
		c.req.path.startsWith("/api/webhook")
		|| c.req.path.startsWith("/admin/webhook")
		|| c.req.path.startsWith("/admin/mail_webhook")
	) {
		if (!c.env.KV) {
			return c.text(msgs.KVNotAvailableMsg, 400);
		}
		if (!getBooleanValue(c.env.ENABLE_WEBHOOK)) {
			return c.text(msgs.WebhookNotEnabledMsg, 403);
		}
	}
	if (!c.env.DB) {
		return c.text(msgs.DBNotAvailableMsg, 400);
	}
	if (!c.env.JWT_SECRET) {
		return c.text(msgs.JWTSecretNotSetMsg, 400);
	}
	await next()
});

const checkUserPayload = async (
	c: Context<HonoCustomType>
): Promise<void> => {
	try {
		const token = c.req.raw.headers.get("x-user-token");
		if (!token) return;
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256") as Partial<UserPayload>;
		// check expired
		if (!payload.exp) return;
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return;
		}
		// Bind the token to both immutable identity attributes. Checking only the
		// numeric id would let a deleted user's token follow a reused row id.
		// null = the DB itself failed (transient), not an invalid credential:
		// flag it so downstream unified routes answer 503 instead of 401 —
		// otherwise a D1 hiccup would make the frontend clear a valid token.
		const active = await isActiveUser(c.env.DB, payload.user_id, payload.user_email);
		if (active === null) {
			console.error("[auth] liveness check unavailable (DB transient failure)");
			c.set("userTokenDbError", true);
			return;
		}
		if (!active) {
			return;
		}
		c.set("userPayload", payload as UserPayload);
	} catch (e) {
		// 分类日志：签名伪造/格式损坏会走到这里，线上聚合探针只能看到 401
		// 计数，无法区分「凭据真的失效」与「verify 内部异常」——留一行指认。
		console.error("[auth] user token verify failed", e);
	}
}

const checkoutUserRolePayload = async (
	c: Context<HonoCustomType>
): Promise<void> => {
	try {
		const token = c.req.raw.headers.get("x-user-access-token");
		if (!token) return;
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256") as Partial<UserPayload> & { user_role?: unknown };
		// check expired
		if (!payload.exp) return;
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return;
		}
		if (typeof payload?.user_role !== "string") return;
		const sessionUser = c.get("userPayload");
		if (sessionUser?.user_id !== undefined && payload.user_id !== sessionUser.user_id) {
			return;
		}
		// Resolve role authoritatively from user_roles rather than trusting
		// cached JWT role claims past revocation.
		if (!(await isActiveUser(c.env.DB, payload.user_id, payload.user_email))) {
			return;
		}
		const dbRole = await commonGetUserRole(c, Number(payload.user_id));
		if (dbRole?.role) {
			c.set("userRolePayload", dbRole.role);
		}
	} catch (e) {
		console.error("[auth] access token verify failed (UX role signal skipped)", e);
	}
}

// api auth
app.use('/api/*', async (c, next) => {
	if (c.req.path.startsWith("/api/new_address")) {
		await checkUserPayload(c);
		await next();
		return;
	}
	if (c.req.path.startsWith("/api/send_mail/external")) {
		// 外部账号发信以「登录用户」而非「域名地址」为鉴权主体：x-user-token
		// 已由 checkUserPayload 写入 userPayload，跳过地址 JWT。
		await checkUserPayload(c);
		await next();
		return;
	}
	if (c.req.path.startsWith("/api/outbound_attachments")) {
		// 待发附件与外部账号发信同属一个用户通道，复用同一层 x-user-token。
		await checkUserPayload(c);
		await next();
		return;
	}
	if (c.req.path === "/api/send_mail" && c.req.method === "POST") {
		await checkUserPayload(c);
	}
	if (c.req.path.startsWith("/api/settings")
		|| c.req.path.startsWith("/api/send_mail")
	) {
		await checkoutUserRolePayload(c);
	}
	if (c.req.path.startsWith("/api/address_login")) {
		await next();
		return;
	}
	if (c.req.path.startsWith("/api/unified")) {
		// 用户登录通道：可选填充 userPayload（无 token 时为空，留给 unified
		// 中间件按 Bearer API-key 处理或返回 401）。与 /api/new_address 同样的
		// 非强制语义。
		await checkUserPayload(c);
		await next();
		return;
	}

	// 地址 JWT 校验（签名、过期时间和当前地址绑定）。删除或替换地址后，旧凭据立即失效。
	const payload = await verifyActiveAddressBearer(
		c,
		c.req.raw.headers.get("Authorization"),
	);
	if (!payload) {
		const lang = c.get("lang") || c.env.DEFAULT_LANG;
		const msgs = i18n.getMessages(lang);
		return c.text(msgs.InvalidAddressCredentialMsg, 401);
	}
	c.set("jwtPayload", payload as JwtPayload);
	await next();
	return;
});
// user_api auth
app.use('/user_api/*', async (c, next) => {
	if (
		c.req.path.startsWith("/user_api/open_settings")
		|| c.req.path.startsWith("/user_api/register")
		|| c.req.path.startsWith("/user_api/login")
		|| c.req.path.startsWith("/user_api/verify_code")
		|| c.req.path.startsWith("/user_api/passkey/authenticate_")
		|| c.req.path.startsWith("/user_api/oauth2")
	) {
		await next();
		return;
	}

	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;
	const msgs = i18n.getMessages(lang);

	try {
		const token = c.req.raw.headers.get("x-user-token");
		if (!token) return c.text(msgs.UserTokenExpiredMsg, 401)
		const payload = await Jwt.verify(token, c.env.JWT_SECRET, "HS256") as Partial<UserPayload>;
		// check expired
		if (!payload.exp) return c.text(msgs.UserTokenExpiredMsg, 401);
		// exp is in seconds
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return c.text(msgs.UserTokenExpiredMsg, 401)
		}
		// null = D1 瞬时故障，存活状态未知：503（可重试）而非 401，避免前端
		// 自愈逻辑把有效 token 当失效清空、把用户踢回登录页。
		const active = await isActiveUser(c.env.DB, payload.user_id, payload.user_email);
		if (active === null) {
			console.error("[auth] user liveness check unavailable (DB transient failure)");
			return c.text(msgs.DBNotAvailableMsg, 503)
		}
		if (!active) {
			return c.text(msgs.UserTokenExpiredMsg, 401)
		}
		c.set("userPayload", payload as UserPayload);
	} catch (e) {
		// verify 抛错（签名/格式问题）→ 401；这里与上方 503 分支语义不同，
		// 分类日志便于聚合探针把 401 上升指认到 verify 环节。
		console.error("[auth] user token verify failed (user_api)", e);
		return c.text(msgs.UserTokenExpiredMsg, 401)
	}
	if (c.req.path.startsWith("/user_api/bind_address")) {
		await checkoutUserRolePayload(c);
	}
	if (c.req.path.startsWith('/user_api/bind_address')
		&& c.req.method === 'POST'
	) {
		const payload = await verifyActiveAddressBearer(
			c,
			c.req.raw.headers.get("Authorization"),
		);
		if (!payload) {
			return c.text(msgs.InvalidAddressCredentialMsg, 401);
		}
		c.set("jwtPayload", payload as JwtPayload);
		await next();
		return;
	}
	await next();
});
// admin auth
app.use('/admin/*', async (c, next) => {

	const hasAdminAuth = !!c.req.raw.headers.get("x-admin-auth");
	const hasAccessToken = !!c.req.raw.headers.get("x-user-access-token");
	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;

	// 解析 x-user-access-token（verify 抛错 -> null，交由 decideAdminAuth 处理）
	let accessTokenPayload: { exp?: number; user_role?: unknown; user_id?: unknown; user_email?: unknown } | null = null;
	// isActiveUser 返回 null（D1 瞬时故障，存活未知）→ decideAdminAuth 拒绝但
	// 不记 IP 失败（否则 D1 抖动会把纯 token 管理员 15min 内 429 锁死）。
	let tokenLivenessUnknown = false;
	if (hasAccessToken) {
		try {
			const raw = c.req.raw.headers.get("x-user-access-token") as string;
			const verifiedPayload = await Jwt.verify(raw, c.env.JWT_SECRET, "HS256") as {
				exp?: number; user_role?: unknown; user_id?: unknown; user_email?: unknown;
			};
			const active = await isActiveUser(c.env.DB, verifiedPayload.user_id, verifiedPayload.user_email);
			if (active === null) {
				tokenLivenessUnknown = true;
				// Expired sentinel keeps decideAdminAuth from falling through to
				// the operator bypass when a revoked role token is presented.
				accessTokenPayload = { exp: 0, user_role: verifiedPayload.user_role };
			} else {
				// A signed token must still reference a live user. Use an expired
				// sentinel instead of null so decideAdminAuth cannot fall through to
				// the operator bypass when a revoked role token is presented.
				accessTokenPayload = active
					? verifiedPayload
					: { exp: 0, user_role: verifiedPayload.user_role };
			}
		} catch { /* verify 抛错 -> null */ }
	}

	const [adminAuthValid, adminFailCount] = await Promise.all([
		checkIsAdmin(c),
		getAdminFailCount(c),
	]);
	const decision = await decideAdminAuth({
		hasAdminAuth,
		hasAccessToken,
		adminAuthValid,
		adminFailCount,
		adminUserRole: c.env.ADMIN_USER_ROLE,
		disableAdminPasswordCheck: getBooleanValue(c.env.DISABLE_ADMIN_PASSWORD_CHECK),
		accessTokenPayload,
		livenessUnknown: tokenLivenessUnknown,
	});

	if (decision.relay) {
		// 命中（头通道有效 -> 清零本窗口失败计数，H3 防误伤后自动恢复）
		if (hasAdminAuth) {
			await clearAdminFailures(c, adminFailCount);
		}
		await next();
		return;
	}

	if (decision.recordFailure) {
		await recordAdminFailure(c);
	}

	const msgs = i18n.getMessages(lang);
	let body: string;
	switch (decision.kind) {
		case "rate_limit":
			body = msgs.RateLimitExceededMsg;
			break;
		case "access_token_expired":
			body = msgs.UserAcceesTokenExpiredMsg;
			break;
		case "role_not_admin":
			body = msgs.UserRoleIsNotAdminMsg;
			break;
		case "db_unavailable":
			body = msgs.DBNotAvailableMsg;
			break;
		default:
			body = msgs.NeedAdminPasswordMsg;
	}
		let finalStatus: 401 | 403 | 429 | 503 = 401;
		if (decision.kind === "role_not_admin") {
			finalStatus = 403;
		} else if (decision.kind === "rate_limit") {
			finalStatus = 429;
		} else if (decision.kind === "db_unavailable") {
			finalStatus = 503;
		}
		return c.text(body, finalStatus);
});


app.route('/', commonApi)
app.route('/', openAuthApi)
app.route('/', mailsApi)
app.route('/', userApi)
app.route('/', adminApi)
app.route('/', apiSendMail)
app.route('/', telegramApi)
app.route('/', unifiedApi)
app.route('/', shardApi)

const health_check = async (c: Context<HonoCustomType>) => {
	const lang = c.req.raw.headers.get("x-lang") || c.env.DEFAULT_LANG;
	const msgs = i18n.getMessages(lang);
	if (!c.env.DB) {
		return c.text(msgs.DBNotAvailableMsg, 400);
	}
	if (!c.env.JWT_SECRET) {
		return c.text(msgs.JWTSecretNotSetMsg, 400);
	}
	if (getDomains(c).length === 0) {
		return c.text(msgs.DomainsNotSetMsg, 400);
	}
	return c.text("OK");
}

app.get('/', health_check)
app.get('/health_check', health_check)
app.all('/*', async c => c.text("Not Found", 404))


const shardOnlyApp = new Hono<HonoCustomType>();
shardOnlyApp.use('/*', cors({
	origin: (origin, c) => resolveCorsOrigin(origin, c.env.FRONTEND_URL),
	allowHeaders: [
		'Content-Type', 'Authorization', 'x-user-token', 'x-user-access-token',
		'x-custom-auth', 'x-admin-auth', 'x-lang', 'x-fingerprint', 'x-idempotency-key',
		'x-one-mail-client', 'x-one-mail-name', 'x-one-mail-mime-type',
	],
	allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
	exposeHeaders: ['Content-Disposition'],
}));
shardOnlyApp.onError(handleApiError);
shardOnlyApp.route('/', shardApi);
shardOnlyApp.get('/', health_check);
shardOnlyApp.get('/health_check', health_check);
shardOnlyApp.all('/*', (c) => c.text("Not Found", 404));

const withQuotaEnv = (env: Bindings): Bindings => attachD1Quota(env);

const scheduleQuotaFlush = (env: Bindings, ctx: ExecutionContext): void => {
	maybeFlushD1Quota(env, {
		waitUntil: (promise) => ctx.waitUntil(promise.catch((error: unknown) => {
			console.error("D1 telemetry flush failed", { error });
		})),
	});
};

export default {
	async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
		try { deployedFleetMode(env); }
		catch {
			return Response.json({ ok: false, error_code: "MODE_DISABLED", retryable: false, request_id: crypto.randomUUID() }, { status: 503 });
		}
		// Service credentials are independent of browser and email API credentials.
		// Handle this before ASSETS and global browser-password middleware.
		if (!isShardMode(env) && new URL(request.url).pathname.startsWith('/internal/fleet/')) {
			return fleetApi.fetch(request, env, ctx);
		}
		const instrumented = withQuotaEnv(env);
		beginHourlyReadScope();
		try {
			if (isShardMode(instrumented)) {
				return await shardOnlyApp.fetch(request, instrumented, ctx);
			}
			return await app.fetch(request, instrumented, ctx);
		} finally {
			void endHourlyReadScope(instrumented, (promise) => ctx.waitUntil(promise.catch((error: unknown) => {
				console.error("D1 hourly slop release failed", { error });
			})));
			scheduleQuotaFlush(instrumented, ctx);
		}
	},
	async email(message: ForwardableEmailMessage, env: Bindings, ctx: ExecutionContext) {
		try { deployedFleetMode(env); }
		catch {
			message.setReject("unsupported fleet mode; data routing is unavailable");
			return;
		}
		if (isShardMode(env)) {
			message.setReject("shard worker does not accept Email Routing");
			return;
		}
		const instrumented = withQuotaEnv(env);
		beginHourlyReadScope();
		try {
			return await email(message, instrumented, ctx);
		} finally {
			void endHourlyReadScope(instrumented, (promise) => ctx.waitUntil(promise.catch((error: unknown) => {
				console.error("D1 hourly slop release failed", { error });
			})));
			scheduleQuotaFlush(instrumented, ctx);
		}
	},
	async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
		deployedFleetMode(env);
		const instrumented = withQuotaEnv(env);
		beginHourlyReadScope();
		try {
			return await scheduled(event, instrumented, ctx);
		} finally {
			try {
				await endHourlyReadScope(instrumented);
				await flushD1Quota(instrumented);
			} catch (error) {
				console.error("Scheduled D1 telemetry flush failed", { error });
			}
		}
	},
}
