'use strict';

const passport = nodebb.require('passport');
const nconf = nodebb.require('nconf');
const winston = nodebb.require('winston');

const db = nodebb.require('./src/database');
const user = nodebb.require('./src/user');
const plugins = nodebb.require('./src/plugins');
const meta = nodebb.require('./src/meta');
const groups = nodebb.require('./src/groups');
const authenticationController = nodebb.require('./src/controllers/authentication');
const routeHelpers = nodebb.require('./src/routes/helpers');
const slugify = nodebb.require('./src/slugify');
const utils = nodebb.require('./public/src/utils');

const OAuth = module.exports;

OAuth.init = async (params) => {
	const { router /* , middleware , controllers */ } = params;
	const controllers = require('./lib/controllers');

	routeHelpers.setupAdminPageRoute(router, '/admin/plugins/sso-oauth2-multiple', controllers.renderAdminPage);
};

OAuth.addRoutes = async ({ router, middleware }) => {
	const controllers = require('./lib/controllers');
	const middlewares = [
		middleware.ensureLoggedIn,
		middleware.admin.checkPrivileges,
	];

	routeHelpers.setupApiRoute(router, 'get', '/oauth2-multiple/discover', middlewares, controllers.getOpenIdMetadata);
	routeHelpers.setupApiRoute(router, 'post', '/oauth2-multiple/upload-icon', middlewares, controllers.uploadIcon);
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
		if (!strategy) {
			return;
		}
		strategy.name = names[idx];
		strategy.enabled = strategy.enabled === 'true' || strategy.enabled === true || strategy.enabled === 1 || strategy.enabled === '1';
		strategy.usePkce = strategy.usePkce === 'true' || strategy.usePkce === true || strategy.usePkce === 1 || strategy.usePkce === '1';
		strategy.callbackUrl = `${nconf.get('url')}/auth/${names[idx]}/callback`;
	});
	return strategies.filter(Boolean);
}

OAuth.loadStrategies = async (strategies) => {
	const passportOAuth = require('passport-oauth').OAuth2Strategy;

	let configured = await OAuth.listStrategies(true);
	configured = configured.filter(obj => obj.enabled);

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
			}, req);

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

	strategies.push(...configured.map(({
		name,
		scope,
		loginLabel,
		registerLabel,
		faIcon,
		iconUrl,
		usePkce,
	}) => {
		const hasCustomIcon = Boolean(iconUrl);
		const fallbackIcon = faIcon || 'fa-right-to-bracket';
		const iconClass = `fa ${fallbackIcon}`;
		const escapedUrl = hasCustomIcon ? iconUrl.replace(/'/g, "\\'") : '';

		return {
			name,
			checkState: !usePkce,
			url: `/auth/${name}`,
			callbackURL: `/auth/${name}/callback`,
			icon: fallbackIcon,
			icons: {
				normal: iconClass,
				square: iconClass,
				...(hasCustomIcon && {
					svg: `<i class="sso-oauth2-icon" style="background-image:url('${escapedUrl}');display:inline-block;width:1em;height:1em;background-size:contain;background-repeat:no-repeat;background-position:center;vertical-align:middle;"></i>`,
				}),
			},
			labels: {
				login: loginLabel || 'Log In',
				register: registerLabel || 'Register',
			},
			color: '#666',
			scope: scope || 'openid email profile',
		};
	}));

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

OAuth.login = async (payload, req) => {
	let uid = await OAuth.getUidByOAuthid(payload.name, payload.oAuthid);
	if (uid !== null) {
		// Existing User
		return ({ uid });
	}

	const { trustEmailVerified, usernameChoice } = await OAuth.getStrategy(payload.name);
	const { email } = payload;
	const email_verified =
		parseInt(trustEmailVerified, 10) &&
		(payload.email_verified || payload.email_verified === true);


	// Check for user via email fallback -- linking path, never shows the picker
	if (email && email_verified) {
		uid = await user.getUidByEmail(payload.email);
	}

	if (uid) {
		await user.setUserField(uid, `${payload.name}Id`, payload.oAuthid);
		await db.setObjectField(`${payload.name}Id:uid`, payload.oAuthid, uid);
		return { uid };
	}

	// Brand-new user. When usernameChoice is on, create with a unique placeholder
	// and stage a session marker so middleware.registrationComplete routes the
	// logged-in user through /register/complete, where our interstitial fires.
	const pickerMode = Boolean(parseInt(usernameChoice, 10) && req);
	const username = pickerMode ?
		`oauth2-tmp-${payload.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` :
		payload.handle;

	uid = await user.create({ username });

	if (email) {
		await user.setUserField(uid, 'email', email);
		if (email_verified) {
			await user.email.confirmByUid(uid);
		}
	}

	await user.setUserField(uid, `${payload.name}Id`, payload.oAuthid);
	await db.setObjectField(`${payload.name}Id:uid`, payload.oAuthid, uid);

	if (pickerMode) {
		req.session.registration = req.session.registration || {};
		req.session.registration.uid = uid;
		req.session.registration._oauth2MultipleRename = {
			provider: payload.name,
			suggestedBase: payload.handle || (email ? email.split('@')[0] : ''),
			email: email || '',
		};
	}

	return { uid };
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

OAuth.addInterstitial = async (data) => {
	const { userData, interstitials } = data;
	const marker = userData && userData._oauth2MultipleRename;
	if (!marker || !userData.uid) {
		return data;
	}

	const suggested = await OAuth.suggestAvailableUsername(marker.suggestedBase, marker.email);

	interstitials.push({
		template: 'partials/oauth2-multiple/choose-username.tpl',
		data: {
			provider: marker.provider,
			suggestedUsername: suggested,
			email: marker.email || '',
		},
		callback: OAuth.onUsernameSubmit,
	});

	return data;
};

OAuth.onUsernameSubmit = async (userData, formData) => {
	const marker = userData && userData._oauth2MultipleRename;
	if (!marker || !userData.uid) {
		return userData;
	}

	const chosen = (formData.username || '').trim();
	if (!chosen || !utils.isUserNameValid(chosen)) {
		throw new Error('[[error:invalid-username]]');
	}

	const slug = slugify(chosen);
	if (!slug) {
		throw new Error('[[error:invalid-username]]');
	}

	const [existingUid, groupExists] = await Promise.all([
		user.getUidByUserslug(slug),
		groups.exists(chosen),
	]);
	if ((existingUid && parseInt(existingUid, 10) !== parseInt(userData.uid, 10)) || groupExists) {
		throw new Error('[[error:username-taken]]');
	}

	await user.updateProfile(userData.uid, { uid: userData.uid, username: chosen }, ['username']);

	// Only our own marker is stripped; registerComplete writes every remaining key
	// (gdpr_consent, acceptTos, ...) to the user hash.
	delete userData._oauth2MultipleRename;
	delete userData.username;
	return userData;
};

OAuth.suggestAvailableUsername = async (handle, email) => {
	const base = ((handle && handle.trim()) ||
		(email && email.split('@')[0]) || 'user').trim();
	const baseSlug = slugify(base);
	if (baseSlug && !(await user.existsBySlug(baseSlug)) && !(await groups.exists(base))) {
		return base;
	}
	for (let i = 1; i < 100; i += 1) {
		const candidate = `${base}${i}`;
		const slug = slugify(candidate);
		/* eslint-disable no-await-in-loop */
		if (slug && !(await user.existsBySlug(slug)) && !(await groups.exists(candidate))) {
			return candidate;
		}
		/* eslint-enable no-await-in-loop */
	}
	return base;
};
