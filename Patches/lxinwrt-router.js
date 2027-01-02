/* LxinWrt Persistent Shell Router (Astro ClientRouter-like UX for LuCI JS Views) */
(function () {
	'use strict';

	if (window.__lxRouterInit) return;
	window.__lxRouterInit = true;

	const SCRIPT_PREFIX = '/cgi-bin/luci';
	const UNSAFE_RE = /(?:logout|reboot|poweroff|flash|openclash|ttyd|sysupgrade|diag|download|export|backup|status\/realtime|channel_analysis)/i;
	const CACHE_TTL_MS = 10000;

	const htmlCache = new Map(); // url -> { text, ts }
	const loadedViewPaths = new Map(); // viewPath -> viewInstance
	const injectedCss = new Set();
	let activeAbort = null;
	let navSeq = 0;
	let barEl = null;
	let barTimer = null;
	let viewObserver = null;

	function ensureProgressBar() {
		if (barEl && barEl.isConnected) return barEl;
		barEl = document.createElement('div');
		barEl.id = 'lx-router-bar';
		barEl.setAttribute('aria-hidden', 'true');
		document.body.appendChild(barEl);
		return barEl;
	}

	function barStart() {
		const el = ensureProgressBar();
		clearTimeout(barTimer);
		el.classList.remove('is-done');
		el.style.width = '18%';
		el.classList.add('is-active');
		requestAnimationFrame(() => {
			if (el.classList.contains('is-active')) el.style.width = '68%';
		});
	}

	function barDone() {
		if (!barEl) return;
		barEl.style.width = '100%';
		barEl.classList.add('is-done');
		clearTimeout(barTimer);
		barTimer = setTimeout(() => {
			if (!barEl) return;
			barEl.classList.remove('is-active', 'is-done');
			barEl.style.width = '0%';
		}, 240);
	}

	function isCurrentPageJsView() {
		if (!document.getElementById('view')) return false;
		const ns = window.L && L.env && L.env.nodespec;
		return !!(ns && ns.action && ns.action.type === 'view');
	}

	function shouldInterceptLink(a, ev) {
		if (!isCurrentPageJsView()) return false;
		if (!a || !a.href) return false;
		if (ev && (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey)) return false;
		if (a.hasAttribute('download') || a.hasAttribute('data-no-router')) return false;
		const target = a.getAttribute('target');
		if (target && target !== '_self') return false;
		if (a.closest('#modemenu')) return false;

		let url;
		try { url = new URL(a.href, window.location.href); } catch { return false; }
		if (url.origin !== window.location.origin) return false;
		if (!url.pathname.startsWith(SCRIPT_PREFIX)) return false;
		if (UNSAFE_RE.test(url.pathname + url.search)) return false;

		// Same path & search (hash-only change or same page)
		if (url.pathname === window.location.pathname && url.search === window.location.search) {
			return false;
		}
		return true;
	}

	function normalizeLuciPath(pathname) {
		return pathname.replace(/\/+$/, '') || '/';
	}

	function fetchHtml(url, signal, consumeCache) {
		const cached = htmlCache.get(url);
		if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
			if (consumeCache) htmlCache.delete(url);
			return Promise.resolve(cached.text);
		}
		return fetch(url, {
			method: 'GET',
			credentials: 'same-origin',
			signal,
			headers: { 'X-Lx-Router': '1' }
		}).then(res => {
			if (!res.ok) throw new Error('HTTP ' + res.status);
			const finalUrl = new URL(res.url, window.location.href);
			if (finalUrl.pathname.includes('sysauth')) throw new Error('AUTH_REDIRECT');
			return res.text().then(text => {
				if (!consumeCache) {
					htmlCache.set(url, { text, ts: Date.now() });
				}
				return text;
			});
		});
	}

	function parseLuciViewPage(html) {
		// Only handle pure LuCI JS Views (never legacy Lua CBI pages)
		if (!html.includes('<!-- Lua compatibility mode active: no -->')) return null;
		if (html.includes('lx-login-body')) return null;

		const viewMatch = html.match(/ui\.instantiateView\(\s*['"]([^'"]+)['"]\s*\)/);
		if (!viewMatch) return null;
		const viewPath = viewMatch[1];

		const envMatch = html.match(/L\s*=\s*new\s+LuCI\(\s*(\{[\s\S]*?\})\s*\)\s*;/);
		if (!envMatch) return null;
		let envObj;
		try { envObj = JSON.parse(envMatch[1]); } catch { return null; }
		if (!envObj || !envObj.dispatchpath) return null;

		const doc = new DOMParser().parseFromString(html, 'text/html');
		const main = doc.querySelector('#maincontent');
		if (!main) return null;

		// Bail out if the page contains extra custom scripts or iframes inside maincontent
		if (main.querySelector('iframe')) return null;
		const scripts = main.querySelectorAll('script');
		for (const s of scripts) {
			if (s.src && !s.src.includes('/luci.js')) return null;
			const code = (s.textContent || '').trim();
			if (code && !code.includes('new LuCI(') && !code.includes('ui.instantiateView(')) return null;
		}

		// Collect page-specific CSS links
		const extraCss = [];
		doc.querySelectorAll('head link[rel="stylesheet"]').forEach(link => {
			const href = link.getAttribute('href') || '';
			if (href.includes('/luci-static/resources/') && !href.includes('/lxinwrt/')) {
				extraCss.push(href);
			}
		});

		return {
			viewPath,
			env: envObj,
			title: doc.title || document.title,
			dataPage: doc.body ? (doc.body.dataset.page || '') : '',
			isDashboard: doc.body ? doc.body.classList.contains('lx-page-dashboard') : false,
			extraCss
		};
	}

	function ensureCss(hrefs) {
		const promises = [];
		for (const href of hrefs) {
			if (injectedCss.has(href)) continue;
			if (document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(href)}"]`)) {
				injectedCss.add(href);
				continue;
			}
			injectedCss.add(href);
			promises.push(new Promise(resolve => {
				const link = document.createElement('link');
				link.rel = 'stylesheet';
				link.href = href;
				link.onload = resolve;
				link.onerror = resolve;
				document.head.appendChild(link);
			}));
		}
		return promises.length ? Promise.all(promises) : Promise.resolve();
	}

	function hidePollIndicator() {
		try {
			if (window.L && L.ui && typeof L.ui.hideIndicator === 'function') {
				L.ui.hideIndicator('poll-status');
			}
			const el = document.querySelector('#indicators span[data-indicator="poll-status"]');
			if (el && el.parentNode) el.parentNode.removeChild(el);
		} catch {}
	}

	function resetCleanUciCache() {
		try {
			const u = window.L && L.uci;
			if (!u || !u.state || !u.loaded || typeof u.unload !== 'function') return;
			const hasUnsaved =
				Object.keys(u.state.changes || {}).length > 0 ||
				Object.keys(u.state.creates || {}).length > 0 ||
				Object.keys(u.state.deletes || {}).length > 0 ||
				Object.keys(u.state.reorder || {}).length > 0;
			if (!hasUnsaved) {
				const pkgs = Object.keys(u.loaded);
				if (pkgs.length > 0) u.unload(pkgs);
			}
		} catch {}
	}

	function cleanupPreviousPage() {
		// Let views like lxinwrt/dashboard tear down their own setInterval/rAF/AbortController cleanly
		try {
			const ev = (typeof PageTransitionEvent === 'function')
				? new PageTransitionEvent('pagehide', { persisted: false })
				: new Event('pagehide');
			window.dispatchEvent(ev);
		} catch {}
		try {
			if (window.L && L.Poll) {
				if (Array.isArray(L.Poll.queue)) L.Poll.queue.length = 0;
				if (L.Poll.timer != null) {
					window.clearInterval(L.Poll.timer);
					delete L.Poll.timer;
				}
				// Reset tick to 0 (matching LuCI's boot state) so subsequent Poll.add() auto-starts!
				L.Poll.tick = 0;
			}
		} catch {}
		// Clear stale in-memory UCI cache if there are no unsaved edits
		// (moved to before load() in navigate() so freshly loaded data is preserved for render())
		// Clear any stale "已暂停" (Paused) indicator
		hidePollIndicator();
		try {
			if (window.L && L.ui && typeof L.ui.hideModal === 'function') {
				L.ui.hideModal();
			}
		} catch {}
		// Close mobile sidebar drawer if open
		document.documentElement.classList.remove('lx-mobile-open');
		if (viewObserver) {
			viewObserver.disconnect();
			viewObserver = null;
		}
	}

	function updateEnv(newEnv) {
		if (!window.L || !L.env) return;
		const keys = ['pathinfo', 'requestpath', 'dispatchpath', 'nodespec', 'token', 'rollback_token'];
		for (const k of keys) {
			if (Object.prototype.hasOwnProperty.call(newEnv, k)) {
				L.env[k] = newEnv[k];
			}
		}
	}

	function updateSidebarActive(targetPathname) {
		const topmenu = document.getElementById('topmenu');
		if (!topmenu) return;
		const normTarget = normalizeLuciPath(targetPathname);

		topmenu.querySelectorAll('.is-active').forEach(el => el.classList.remove('is-active'));
		topmenu.querySelectorAll('[aria-current="page"]').forEach(el => el.removeAttribute('aria-current'));

		let matchedLink = null;
		const links = topmenu.querySelectorAll('a[href]');
		for (const a of links) {
			let linkUrl;
			try { linkUrl = new URL(a.href, window.location.href); } catch { continue; }
			const normLink = normalizeLuciPath(linkUrl.pathname);
			if (normLink === normTarget) {
				matchedLink = a;
				break;
			}
		}

		// Prefix match for tabbed subpages (e.g. /admin/network/firewall/rules -> /admin/network/firewall)
		if (!matchedLink) {
			let bestLen = 0;
			for (const a of links) {
				let linkUrl;
				try { linkUrl = new URL(a.href, window.location.href); } catch { continue; }
				const normLink = normalizeLuciPath(linkUrl.pathname);
				if (normLink.length > SCRIPT_PREFIX.length && normTarget.startsWith(normLink + '/') && normLink.length > bestLen) {
					matchedLink = a;
					bestLen = normLink.length;
				}
			}
		}

		if (matchedLink) {
			matchedLink.classList.add('is-active');
			matchedLink.setAttribute('aria-current', 'page');
			const group = matchedLink.closest('.lx-nav-group');
			if (group) {
				group.classList.add('is-active', 'is-open');
				const btn = group.querySelector(':scope > .lx-nav-item-btn');
				if (btn) btn.setAttribute('aria-expanded', 'true');
			}
		}
	}

	function localizeMenuTitle(node, fallback) {
		const raw = node && node.title ? node.title : (fallback || '');
		const isZh = /^zh/i.test(document.documentElement.lang || (window.L && L.env && L.env.lang) || '');
		if (raw === 'Dashboard' && isZh) return '仪表盘';
		return typeof window._ === 'function' ? window._(raw) : raw;
	}

	function updateChromeFromMenu(newEnv) {
		if (!window.L || !L.ui || !L.ui.menu || typeof L.ui.menu.load !== 'function') return;
		L.ui.menu.load().then(tree => {
			if (!tree) return;
			const dp = newEnv.dispatchpath || [];
			// 1. Update Breadcrumb
			const bc = document.getElementById('lx-breadcrumb');
			if (bc) {
				const crumbs = [];
				let node = tree;
				for (let i = 0; i < dp.length && node && node.children; i++) {
					node = node.children[dp[i]];
					if (!node) break;
					if (i > 0 && node.title) {
						const t = localizeMenuTitle(node, dp[i]);
						if (!crumbs.length || crumbs[crumbs.length - 1] !== t) {
							crumbs.push(t);
						}
					}
				}
				if (crumbs.length) {
					bc.textContent = '';
					crumbs.forEach((label, idx) => {
						if (idx > 0) {
							const sep = document.createElement('span');
							sep.className = 'lx-crumb-sep';
							sep.setAttribute('aria-hidden', 'true');
							sep.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';
							bc.appendChild(sep);
						}
						const span = document.createElement('span');
						span.className = idx === crumbs.length - 1 ? 'lx-crumb-current' : 'lx-crumb-parent';
						if (idx === crumbs.length - 1) span.setAttribute('aria-current', 'page');
						const txt = document.createElement('span');
						txt.className = 'lx-crumb-text';
						txt.textContent = label;
						span.appendChild(txt);
						bc.appendChild(span);
					});
				}
			}

			// 2. Update Tabmenu
			const tm = document.getElementById('tabmenu');
			if (tm) {
				tm.textContent = '';
				tm.style.display = 'none';
				if (dp.length >= 3) {
					let cur = tree;
					let base = '';
					for (let i = 0; i < 3 && cur; i++) {
						cur = cur.children ? cur.children[dp[i]] : null;
						base += (base ? '/' : '') + dp[i];
					}
					if (cur && cur.children) {
						const children = (typeof L.ui.menu.getChildren === 'function')
							? L.ui.menu.getChildren(cur)
							: Object.keys(cur.children)
								.map(k => Object.assign({ name: k }, cur.children[k]))
								.filter(c => c.satisfied !== false && c.title)
								.sort((a, b) => (a.order || 999) - (b.order || 999));
						if (children && children.length > 0) {
							const ul = document.createElement('ul');
							ul.className = 'tabs';
							children.forEach(ch => {
								const li = document.createElement('li');
								const active = dp[3] === ch.name;
								li.className = 'tabmenu-item-' + ch.name + (active ? ' active' : '');
								const a = document.createElement('a');
								a.href = L.url(base, ch.name);
								a.textContent = localizeMenuTitle(ch, ch.name);
								li.appendChild(a);
								ul.appendChild(li);
							});
							tm.appendChild(ul);
							tm.style.display = '';
						}
					}
				}
			}
		}).catch(() => {});
	}

	function animateViewSwap(applyDom) {
		const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		if (!reduced && typeof document.startViewTransition === 'function') {
			return document.startViewTransition(() => {
				applyDom();
			}).finished.catch(() => {});
		}
		applyDom();
		const vp = document.getElementById('view');
		if (vp && !reduced) {
			vp.classList.remove('lx-view-enter');
			void vp.offsetWidth;
			vp.classList.add('lx-view-enter');
		}
		return Promise.resolve();
	}

	function watchFirstRender(vp) {
		if (!vp) return;
		const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		if (reduced) return;
		if (viewObserver) viewObserver.disconnect();
		viewObserver = new MutationObserver(() => {
			if (!vp.querySelector('.spinning') && vp.children.length > 0) {
				viewObserver.disconnect();
				viewObserver = null;
				vp.classList.remove('lx-view-enter');
				void vp.offsetWidth;
				vp.classList.add('lx-view-enter');
			}
		});
		viewObserver.observe(vp, { childList: true });
		setTimeout(() => {
			if (viewObserver) {
				viewObserver.disconnect();
				viewObserver = null;
			}
		}, 8000);
	}

	function navigate(url, opts) {
		const isPop = opts && opts.pop;
		const mySeq = ++navSeq;
		if (activeAbort) {
			activeAbort.abort();
			activeAbort = null;
		}
		const controller = new AbortController();
		activeAbort = controller;

		barStart();

		fetchHtml(url, controller.signal, true)
			.then(html => {
				if (mySeq !== navSeq) return;
				const parsed = parseLuciViewPage(html);
				if (!parsed) {
					// Unsupported (Lua / plugin / custom script): clean native fallback
					barDone();
					window.location.href = url;
					return;
				}
				return ensureCss(parsed.extraCss).then(() => {
					if (mySeq !== navSeq) return;
					const targetUrlObj = new URL(url, window.location.href);
					const className = 'view.' + parsed.viewPath.replace(/\//g, '.');
					const cachedView = loadedViewPaths.get(parsed.viewPath);

					const applyMeta = () => {
						updateEnv(parsed.env);
						document.title = parsed.title;
						document.body.dataset.page = parsed.dataPage;
						document.body.classList.toggle('lx-page-dashboard', parsed.isDashboard);
						if (!isPop) {
							history.pushState({ lxRouter: true }, parsed.title, url);
						}
						updateSidebarActive(targetUrlObj.pathname);
						updateChromeFromMenu(parsed.env);
					};

					let vp = document.getElementById('view');
					if (!vp) {
						const main = document.getElementById('maincontent');
						if (!main) {
							window.location.href = url;
							return;
						}
						vp = document.createElement('div');
						vp.id = 'view';
						main.appendChild(vp);
					}

					if (cachedView && typeof cachedView.render === 'function') {
						// Clear stale UCI cache BEFORE load() so the view fetches fresh config and keeps it for render()
						resetCleanUciCache();
						// Astro-like golden path: load data in background while old page stays visible,
						// then clean up old polls BEFORE calling render() so new page's poll.add() stays alive!
						return Promise.resolve(typeof cachedView.load === 'function' ? cachedView.load() : undefined)
							.then(data => {
								if (mySeq !== navSeq) return;
								cleanupPreviousPage();
								applyMeta();
								return cachedView.render(data);
							})
							.then(nodes => {
								if (mySeq !== navSeq) return;
								return animateViewSwap(() => {
									L.dom.content(vp, nodes);
									if (typeof cachedView.addFooter === 'function') {
										L.dom.append(vp, cachedView.addFooter());
									}
									window.scrollTo({ top: 0, behavior: 'instant' });
								}).then(() => {
									if (mySeq !== navSeq) return;
									try {
										if (window.L && L.Poll && Array.isArray(L.Poll.queue) && L.Poll.queue.length > 0 && !L.Poll.active()) {
											L.Poll.start();
										} else if (!window.L || !L.Poll || !L.Poll.queue || L.Poll.queue.length === 0) {
											hidePollIndicator();
										}
									} catch {}
								});
							});
					}

					// First time visiting this view in this session: keep sidebar persistent,
					// load module via L.require(), and animate smoothly when content mounts.
					cleanupPreviousPage();
					resetCleanUciCache();
					applyMeta();
					vp.classList.remove('lx-view-enter');
					L.dom.content(vp, L.dom.create('div', { 'class': 'spinning' }, 'Loading view…'));
					watchFirstRender(vp);
					window.scrollTo({ top: 0, behavior: 'instant' });

					return L.require(className).then(view => {
						if (view && typeof view.render === 'function') {
							loadedViewPaths.set(parsed.viewPath, view);
						}
					});
				});
			})
			.then(() => {
				if (mySeq === navSeq) barDone();
			})
			.catch(err => {
				if (err && err.name === 'AbortError') return;
				if (mySeq !== navSeq) return;
				barDone();
				window.location.href = url;
			});
	}

	// Register initial page view into cache once loaded
	function rememberInitialView() {
		try {
			const ns = window.L && L.env && L.env.nodespec;
			if (ns && ns.action && ns.action.type === 'view' && ns.action.path) {
				const vPath = ns.action.path;
				const className = 'view.' + vPath.replace(/\//g, '.');
				if (window.L && typeof L.require === 'function') {
					L.require(className).then(v => {
						if (v && typeof v.render === 'function') loadedViewPaths.set(vPath, v);
					}).catch(() => {});
				}
			}
		} catch {}
	}

	// Click interception
	document.addEventListener('click', ev => {
		const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
		if (!shouldInterceptLink(a, ev)) return;
		ev.preventDefault();
		navigate(a.href);
	}, true);

	// Hover prefetch (Astro-like snappy feel)
	let hoverTimer = null;
	document.addEventListener('pointerover', ev => {
		const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
		if (!shouldInterceptLink(a, null)) return;
		clearTimeout(hoverTimer);
		const href = a.href;
		hoverTimer = setTimeout(() => {
			if (!htmlCache.has(href) || (Date.now() - htmlCache.get(href).ts) >= CACHE_TTL_MS) {
				fetchHtml(href, undefined, false).catch(() => {});
			}
		}, 65);
	}, { passive: true });

	// Back / Forward support
	window.addEventListener('popstate', () => {
		if (UNSAFE_RE.test(window.location.pathname + window.location.search)) {
			window.location.reload();
			return;
		}
		navigate(window.location.href, { pop: true });
	});

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', () => setTimeout(rememberInitialView, 300), { once: true });
	} else {
		setTimeout(rememberInitialView, 300);
	}
})();
