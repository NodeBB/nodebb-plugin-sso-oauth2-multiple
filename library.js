'use strict';

const passport = nodebb.require('passport');
const nconf = nodebb.require('nconf');
const winston = nodebb.require('winston');

const db = nodebb.require('./src/database');
const user = nodebb.require('./src/user');
const plugins = nodebb.require('./src/plugins');
const meta = nodebb.require('./src/meta');
const groups = nodebb.require('./src/groups');
const utils = nodebb.require('./src/utils');
const slugify = nodebb.require('./src/slugify');
const authenticationController = nodebb.require('./src/controllers/authentication');
const routeHelpers = nodebb.require('./src/routes/helpers');
const controllerHelpers = nodebb.require('./src/controllers/helpers');

const OAuth = module.exports;

OAuth.init = async (params) => {
	const { router /* , middleware , controllers */ } = params;
	const controllers = require('./lib/controllers');

	routeHelpers.setupAdminPageRoute(router, '/admin/plugins/sso-oauth2-multiple', controllers.renderAdminPage);

	// Plugin routes come before NodeBB's SSO callbacks: a refused silent login (no session on the provider)
	// goes back to the page, still signed out, instead of the error page
	router.get('/auth/:strategy/callback', (req, res, next) => {
		if (!req.query.error || !req.session.oauthSilentLogin) {
			return next();
		}
		delete req.session.oauthSilentLogin;
		const target = req.session.next || '/';
		delete req.session.next;
		controllerHelpers.redirect(res, target);
	});
};

// Silent login asked by the theme (?silent=1) when a provider session is open: no provider screen at all
OAuth.silentLoginOptions = async (data) => {
	const { req, opts } = data;
	if (req.query.silent === '1') {
		opts.prompt = 'none';
		req.session.oauthSilentLogin = true;
	} else {
		delete req.session.oauthSilentLogin;
	}
	return data;
};

// What the theme needs for the silent login: the provider's origin (for its /session/check) and the login route.
// Only when a single strategy is enabled, as for the logout.
let silentLogin = null;

OAuth.addSilentLoginConfig = async (config) => {
	config.oauthSilentLogin = silentLogin;
	return config;
};

OAuth.addRoutes = async ({ router, middleware }) => {
	const controllers = require('./lib/controllers');
	const middlewares = [
		middleware.ensureLoggedIn,
		middleware.admin.checkPrivileges,
	];

	routeHelpers.setupApiRoute(router, 'get', '/oauth2-multiple/discover', middlewares, controllers.getOpenIdMetadata);

	routeHelpers.setupApiRoute(router, 'post', '/oauth2-multiple/strategies', middlewares, controllers.editStrategy);
	routeHelpers.setupApiRoute(router, 'get', '/oauth2-multiple/strategies/:name', middlewares, controllers.getStrategy);
	routeHelpers.setupApiRoute(router, 'delete', '/oauth2-multiple/strategies/:name', middlewares, controllers.deleteStrategy);

	routeHelpers.setupApiRoute(router, 'get', '/oauth2-multiple/provider/:provider/user/:oAuthId', middlewares, controllers.userByOAuthId);
};

OAuth.addAdminNavigation = (header) => {
	header.authentication.push({
		route: '/plugins/sso-oauth2-multiple',
		icon: 'fa-tint',
		name: 'Multiple OAuth2',
	});

	return header;
};

OAuth.listStrategies = async (full) => {
	const names = await db.getSortedSetMembers('oauth2-multiple:strategies');
	names.sort();

	return await getStrategies(names, full);
};

OAuth.getStrategy = async (name) => {
	const strategies = await getStrategies([name], true);
	return strategies.length ? strategies[0] : null;
};

async function getStrategies(names, full) {
	const strategies = await db.getObjects(names.map(name => `oauth2-multiple:strategies:${name}`), full ? undefined : ['enabled']);
	strategies.forEach((strategy, idx) => {
		strategy.name = names[idx];
		strategy.enabled = strategy.enabled === 'true' || strategy.enabled === true || strategy.enabled === 1 || strategy.enabled === '1';
		strategy.usePkce = strategy.usePkce === 'true' || strategy.usePkce === true || strategy.usePkce === 1 || strategy.usePkce === '1';
		strategy.callbackUrl = `${nconf.get('url')}/auth/${names[idx]}/callback`;
	});

	return strategies;
}

OAuth.loadStrategies = async (strategies) => {
	const passportOAuth = require('passport-oauth').OAuth2Strategy;

	let configured = await OAuth.listStrategies(true);
	configured = configured.filter(obj => obj.enabled);
	silentLogin = null;
	if (configured.length === 1) {
		try {
			silentLogin = {
				issuer: new URL(configured[0].authUrl).origin,
				loginUrl: `/auth/${configured[0].name}`,
			};
		} catch (err) {
			winston.error(`[plugin/sso-oauth2-multiple] Invalid authorization url for strategy ${configured[0].name}: ${err.message}`);
		}
	}

	const configs = configured.map(({
		name,
		authUrl: authorizationURL,
		tokenUrl: tokenURL,
		id: clientID,
		secret: clientSecret,
		callbackUrl: callbackURL,
		usePkce,
	}) => new passportOAuth({
		authorizationURL,
		tokenURL,
		clientID,
		clientSecret,
		callbackURL,
		state: true,
		pkce: usePkce ? true : false,
		passReqToCallback: true,
	}, async (req, token, secret, profile, done) => {
		const { id, displayName, email, email_verified } = profile;
		if (![id, displayName, email].every(Boolean)) {
			return done(new Error('insufficient-scope'));
		}
		try {
			const user = await OAuth.login({
				name,
				oAuthid: id,
				handle: displayName,
				email,
				email_verified,
			});
			winston.verbose(`[plugin/sso-oauth2-multiple] Successful login to uid ${user.uid} via ${name} (remote id ${id})`);
			await authenticationController.onSuccessfulLogin(req, user.uid);
			await OAuth.assignGroups({ provider: name, user, profile });
			await OAuth.updateProfile(user.uid, profile);
			done(null, user);

			plugins.hooks.fire('action:oauth2.login', { name, user, profile });
		} catch (err) {
			done(err);
		}
	}));

	configs.forEach((strategy, idx) => {
		strategy.userProfile = OAuth.getUserProfile.bind(strategy, configured[idx].name, configured[idx].userRoute);
		passport.use(configured[idx].name, strategy);
	});

	strategies.push(...configured.map(({ name, scope, loginLabel, registerLabel, faIcon, usePkce }) => ({
		name,
		checkState: usePkce ? false : true,
		url: `/auth/${name}`,
		callbackURL: `/auth/${name}/callback`,
		icon: faIcon || 'fa-right-to-bracket',
		icons: {
			normal: `fa ${faIcon || 'fa-right-to-bracket'}`,
			square: `fa ${faIcon || 'fa-right-to-bracket'}`,
		},
		labels: {
			login: loginLabel || 'Log In',
			register: registerLabel || 'Register',
		},
		color: '#666',
		scope: scope || 'openid email profile',
	})));

	return strategies;
};

OAuth.getUserProfile = function (name, userRoute, accessToken, done) {
	// If your OAuth provider requires the access token to be sent in the query parameters
	// instead of the request headers, comment out the next line:
	this._oauth2._useAuthorizationHeaderForGET = true;

	this._oauth2.get(userRoute, accessToken, async (err, body/* , res */) => {
		if (err) {
			return done(err);
		}

		try {
			const json = JSON.parse(body);
			const profile = await OAuth.parseUserReturn(name, json);
			profile.provider = name;
			done(null, profile);
		} catch (e) {
			done(e);
		}
	});
};

OAuth.parseUserReturn = async (provider, profile) => {
	const {
		id, sub,
		name, nickname, preferred_username,
		given_name, middle_name, family_name,
		picture, roles, email, email_verified,
	} = profile;
	const { usernameViaEmail, forceUsernameViaEmail, idKey } = await OAuth.getStrategy(provider);

	const displayName = nickname || preferred_username || name;

	const combinedFullName = [given_name, middle_name, family_name].filter(Boolean).join(' ');
	const fullname = name || combinedFullName;

	const normalized = {
		provider,
		id: profile[idKey] || id || sub,
		displayName,
		fullname,
		picture,
		roles,
		email,
		email_verified,
	};

	if (forceUsernameViaEmail || (!normalized.displayName && email && usernameViaEmail === 'on')) {
		normalized.displayName = email.split('@')[0];
	}

	return normalized;
};

OAuth.getAssociations = async () => {
	let { roles, groups } = await meta.settings.get('sso-oauth2-multiple');
	if (!roles || !groups) {
		return [];
	}

	if (!Array.isArray(groups)) {
		groups = groups.split(',');
	}
	if (!Array.isArray(roles)) {
		roles = roles.split(',');
	}
	return roles.map((role, idx) => ({
		role,
		group: groups[idx],
	}));
};

OAuth.login = async (payload) => {
	const { trustEmailVerified } = await OAuth.getStrategy(payload.name);
	const { email } = payload;
	const email_verified =
		parseInt(trustEmailVerified, 10) &&
		(payload.email_verified || payload.email_verified === true);

	let uid = await OAuth.getUidByOAuthid(payload.name, payload.oAuthid);
	if (uid !== null) {
		// Existing user: keep the email in sync with the provider when the provider is trusted
		if (email && email_verified) {
			await OAuth.syncVerifiedEmail(uid, email);
		}
		return ({ uid });
	}


	// Check for user via email fallback
	if (email && email_verified) {
		uid = await user.getUidByEmail(payload.email);
	}

	if (!uid) {
		// New user
		uid = await user.create({
			username: OAuth.safeUsername(payload.handle, email, payload.oAuthid),
		});

		// Automatically confirm user email
		if (email) {
			await user.setUserField(uid, 'email', email);

			if (email_verified) {
				await user.email.confirmByUid(uid);
			}
		}
	}

	// Save provider-specific information to the user
	await user.setUserField(uid, `${payload.name}Id`, payload.oAuthid);
	await db.setObjectField(`${payload.name}Id:uid`, payload.oAuthid, uid);

	return { uid };
};

// NodeBB refuses some characters in usernames (invalid-username), which would make the login fail:
// strip them, then fall back to the email local part, then to the provider id.
// An email used as username keeps only its local part, so the address is not shown publicly.
// Taken usernames are not handled here: NodeBB adds a suffix itself.
OAuth.safeUsername = (handle, email, oAuthid) => {
	const allowed = /[^'" \-+.*[\]0-9\u00BF-\u1FFF\u2C00-\uD7FF\w]/g;
	const clean = value => String(value || '').replace(allowed, '').replace(/\s+/g, ' ').trim();
	const isValid = name => utils.isUserNameValid(name) && utils.isSlugValid(slugify(name));

	const localPart = value => String(value || '').split('@')[0];
	const candidates = [clean(localPart(handle)), clean(localPart(email)), `user-${oAuthid}`];
	const username = candidates.find(isValid) || `user-${Date.now()}`;
	if (username !== handle) {
		winston.info(`[plugin/sso-oauth2-multiple] Username "${handle}" changed to "${username}" (characters refused by NodeBB)`);
	}
	return username;
};

// Sets the provider's verified email on an existing user and confirms it.
// Skipped (with a warning) when another account already owns this email.
OAuth.syncVerifiedEmail = async (uid, email) => {
	const current = await user.getUserFields(uid, ['email', 'email:confirmed']);
	if (current.email === email && parseInt(current['email:confirmed'], 10) === 1) {
		return;
	}

	const ownerUid = await user.getUidByEmail(email);
	if (ownerUid && parseInt(ownerUid, 10) !== parseInt(uid, 10)) {
		winston.warn(`[plugin/sso-oauth2-multiple] Email of uid ${uid} not synced: already used by uid ${ownerUid}`);
		return;
	}

	try {
		if (current.email !== email) {
			await user.setUserField(uid, 'email', email);
		}
		await user.email.confirmByUid(uid);
	} catch (err) {
		winston.warn(`[plugin/sso-oauth2-multiple] Email of uid ${uid} not confirmed: ${err.message}`);
	}
};

OAuth.assignGroups = async ({ user, profile }) => {
	const oauthRoles = profile.roles || [];
	if (!Array.isArray(oauthRoles)) {
		winston.verbose(`[plugin/sso-oauth2-multiple] roles should be an array, got ${oauthRoles}`);
		return;
	}
	if (!profile.roles) {
		winston.verbose('[plugin/sso-oauth2-multiple] no roles claim from provider, removing user from all mapped groups');
	}
	const { uid } = user;
	const associations = await OAuth.getAssociations();
	const { toJoin, toLeave } = associations.reduce((memo, { role, group }) => {
		if (oauthRoles.includes(role)) {
			memo.toJoin.push(group);
		} else {
			memo.toLeave.push(group);
		}

		return memo;
	}, { toJoin: [], toLeave: [] });
	if (toLeave.length) {
		winston.verbose(`[plugin/sso-oauth2-multiple] uid ${uid} now leaving ${toLeave.length} these user groups: ${toLeave.join(', ')}`);
		await groups.leave(toLeave, uid);
	}
	if (toJoin.length) {
		await groups.join(toJoin, uid);
		winston.verbose(`[plugin/sso-oauth2-multiple] uid ${uid} now a part of ${toJoin.length} these user groups: ${toJoin.join(', ')}`);
	}
};

OAuth.updateProfile = async (uid, profile) => {
	const fields = ['fullname', 'picture'];
	const strategy = await OAuth.getStrategy(profile.provider);
	const allowList = [];

	const payload = fields.reduce((memo, field) => {
		const setting = `sync${field[0].toUpperCase()}${field.slice(1)}`;
		if (strategy[setting] && parseInt(strategy[setting], 10)) {
			memo[field] = profile[field];
			if (field === 'picture') {
				allowList.push('picture');
			}
		}

		return memo;
	}, {});
	payload.uid = uid;

	await user.updateProfile(uid, payload, allowList);
};

OAuth.getUidByOAuthid = async (name, oAuthid) => db.getObjectField(`${name}Id:uid`, oAuthid);

OAuth.deleteUserData = async (data) => {
	const names = await db.getSortedSetMembers('oauth2-multiple:strategies');
	const oAuthIds = await user.getUserFields(data.uid, names.map(name => `${name}Id`));
	Object.keys(oAuthIds).forEach((prop) => {
		if (!names.includes(prop.replace(/Id$/, ''))) {
			delete oAuthIds[prop];
		}
	});

	const promises = [];
	for (const [provider, id] of Object.entries(oAuthIds)) {
		if (id) {
			promises.push(db.deleteObjectField(`${provider}:uid`, id));
		}
	}

	await Promise.all(promises);
};

// If this filter is not there, the deleteUserData function will fail when getting the oauthId for deletion.
OAuth.whitelistFields = async (params) => {
	const names = await db.getSortedSetMembers('oauth2-multiple:strategies');
	params.whitelist.push(...names.map(name => `${name}Id`));

	return params;
};

OAuth.handleLogout = async (payload) => {
	const strategies = await OAuth.listStrategies(true);
	const candidates = strategies.filter(strategy => strategy.enabled && strategy.logoutUrl);
	if (!candidates.length) {
		return payload;
	}

	// This filter carries no uid, so the strategy backing the session cannot be resolved
	// when several providers advertise a logout url.
	if (candidates.length > 1) {
		winston.warn('[plugin/sso-oauth2-multiple] Several enabled strategies define a logout url, skipping provider logout');
		return payload;
	}

	const [strategy] = candidates;
	try {
		const endSession = new URL(strategy.logoutUrl);
		endSession.searchParams.set('client_id', strategy.id);
		// Providers compare this uri strictly, hence the enforced trailing slash
		endSession.searchParams.set('post_logout_redirect_uri', `${nconf.get('url').replace(/\/$/, '')}/`);
		payload.next = endSession.toString();
	} catch (err) {
		// A malformed logout url must not prevent the local logout from completing
		winston.error(`[plugin/sso-oauth2-multiple] Invalid logout url for strategy ${strategy.name}: ${err.message}`);
	}

	return payload;
};
