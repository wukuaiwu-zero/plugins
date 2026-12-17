/**
 * DeepSeek Harness (dsh) Client plugin for WaveIDE.
 *
 * Registers two right-sidebar page tabs — Wave UniApp & Wave GitLess — with
 * guide entries, tab chip icons, live theme synchronization, session workspace
 * syncing, and native DSH file opening.
 */
window.__ModuleLoader__.load({
  id: 'wave-ide',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = 'waveIde';
    const UNIAPP_ID = 'wave-ide/uniapp';
    const UNIAPP_KIND = 'wave-uniapp';
    const GITLESS_ID = 'wave-ide/gitless';
    const GITLESS_KIND = 'wave-gitless';

    const zh = {
      'uniapp.title': 'Wave UniApp',
      'uniapp.guideDesc': '免开 HBuilderX 编译 H5、WGT 热更打包、小程序与通用项目运行',
      'gitless.title': 'Wave GitLess',
      'gitless.guideDesc': '可视化分支图谱、并排 Diff、Hunk 局部暂存、Blame 与冲突解决',
      'status.loading': '正在加载面板...',
      'status.loadFailed': '面板加载失败',
      'status.retry': '重新加载',
      'feedback.copied': '已复制提示词到剪贴板，可直接粘贴到当前对话发送给 AI',
      'feedback.copyFailed': '复制到剪贴板失败',
      'feedback.openFileFailed': '打开文件失败',
    };

    const en = {
      'uniapp.title': 'Wave UniApp',
      'uniapp.guideDesc': 'UniApp H5 preview, WGT hot-update build, Mini Program & dev runner',
      'gitless.title': 'Wave GitLess',
      'gitless.guideDesc': 'Visual branch graph, side-by-side diff, hunk staging, blame & merge',
      'status.loading': 'Loading panel...',
      'status.loadFailed': 'Failed to load panel',
      'status.retry': 'Reload',
      'feedback.copied': 'Copied prompt to clipboard. Paste it into the chat to send to AI.',
      'feedback.copyFailed': 'Failed to copy to clipboard',
      'feedback.openFileFailed': 'Failed to open file',
    };

    function WaveUniAppIcon(props) {
      const size = (props && props.size) || 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          className: props && props.className,
          style: { display: 'block', flexShrink: 0 },
        },
        h('path', {
          d: 'M3 14.5C5.2 14.5 6.2 9.5 8.5 9.5C10.8 9.5 11.4 16.5 13.8 16.5C16.2 16.5 17.2 7.5 19.5 7.5C20.4 7.5 21 8.5 21.5 9.5',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 19.5, cy: 16.5, r: 2, fill: 'currentColor' }),
      );
    }

    function WaveGitLessIcon(props) {
      const size = (props && props.size) || 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          className: props && props.className,
          style: { display: 'block', flexShrink: 0 },
        },
        h('circle', { cx: 6, cy: 6, r: 2.5, stroke: 'currentColor', strokeWidth: 2 }),
        h('circle', { cx: 6, cy: 18, r: 2.5, stroke: 'currentColor', strokeWidth: 2 }),
        h('circle', { cx: 18, cy: 9, r: 2.5, stroke: 'currentColor', strokeWidth: 2 }),
        h('path', {
          d: 'M6 8.5V15.5M6 15.5C6 12.5 18 13.5 18 11.5',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
        }),
      );
    }

    function absoluteFileAddress(absPath) {
      const normalized = String(absPath || '').replace(/\\/g, '/');
      const unc = normalized.startsWith('//');
      const absolute = normalized.replace(/^\/+/, '');
      const encoded = absolute
        .split('/')
        .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
        .join('/');
      return `dsh-resource://file/absolute/${unc ? '/' : ''}${encoded}`;
    }

    function selectSessionWorkspace(state, sessionId) {
      if (!state || !sessionId) return undefined;
      const p1 = state.projectionsBySession && state.projectionsBySession[sessionId] &&
        state.projectionsBySession[sessionId].values &&
        state.projectionsBySession[sessionId].values.workingDirectory;
      if (typeof p1 === 'string' && p1) return p1;
      const row = state.byId && state.byId[sessionId];
      const p2 = row && row.projectionValues && row.projectionValues.workingDirectory;
      if (typeof p2 === 'string' && p2) return p2;
      const cwd = row && row.cwd;
      return typeof cwd === 'string' && cwd ? cwd : undefined;
    }

    function createTabTitle(IconComponent) {
      return function WaveTabTitle(props) {
        const { tab } = props.useTabInfo();
        return h(
          React.Fragment,
          null,
          h(IconComponent, { size: 15 }),
          tab.title,
        );
      };
    }

    function createPanelBody(kind, titleKey) {
      return function WavePanelBody(props) {
        const { useTabInfo, sessionId, useSessions, useTheme, t } = props;
        const { tab, panel } = useTabInfo();
        const theme =
          typeof useTheme === 'function'
            ? useTheme((s) => (s && s.active && s.active.colorScheme === 'light' ? 'light' : 'dark'))
            : 'dark';
        const workspaceDir =
          typeof useSessions === 'function' && sessionId
            ? useSessions((state) => selectSessionWorkspace(state, sessionId))
            : undefined;

        const iframeRef = useRef(null);
        const themeRef = useRef(theme);
        const workspaceRef = useRef(workspaceDir);
        const syncedWorkspaceRef = useRef('');
        themeRef.current = theme;
        workspaceRef.current = workspaceDir;

        const [html, setHtml] = useState(null);
        const [error, setError] = useState(null);
        const [reloadTick, setReloadTick] = useState(0);

        const reload = useCallback(() => {
          syncedWorkspaceRef.current = '';
          setReloadTick((n) => n + 1);
        }, []);

        useEffect(() => {
          if (tab && tab.actions && typeof tab.actions.bindCommands === 'function') {
            return tab.actions.bindCommands({ refresh: reload });
          }
          return undefined;
        }, [tab, reload]);

        useEffect(() => {
          let cancelled = false;
          setError(null);
          fetch(`wave-ide/ui/${kind}`, { cache: 'no-store' })
            .then((resp) => {
              if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
              }
              return resp.text();
            })
            .then((text) => {
              if (!cancelled) setHtml(text);
            })
            .catch((err) => {
              if (!cancelled) {
                setError(err instanceof Error ? err.message : String(err));
              }
            });
          return () => {
            cancelled = true;
          };
        }, [reloadTick]);

        useEffect(() => {
          const win = iframeRef.current && iframeRef.current.contentWindow;
          if (win) {
            win.postMessage({ type: 'wave:theme', theme }, '*');
          }
        }, [theme]);

        useEffect(() => {
          const onMessage = async (event) => {
            const win = iframeRef.current && iframeRef.current.contentWindow;
            if (!win || event.source !== win) return;
            const msg = event.data;
            if (!msg || typeof msg !== 'object') return;
            const type = typeof msg.type === 'string' ? msg.type : '';

            if (type === 'wave:ready') {
              win.postMessage(
                {
                  type: 'wave:init',
                  theme: themeRef.current,
                  canSendMessage: true,
                },
                '*',
              );
              return;
            }

            const id = typeof msg.id === 'number' ? msg.id : -1;

            if (type === 'wave:openFile') {
              const absPath = typeof msg.absPath === 'string' ? msg.absPath : '';
              const line = typeof msg.line === 'number' && msg.line > 0 ? msg.line : undefined;
              try {
                if (!absPath) throw new Error('invalid path');
                const address = absoluteFileAddress(absPath);
                const opts = {};
                if (line) opts.params = { line };
                if (panel && !panel.isFloating) opts.paneId = panel.id;
                tab.actions.openResource(address, opts);
                win.postMessage({ type: 'wave:openFileResult', id, ok: true }, '*');
              } catch (err) {
                win.postMessage(
                  {
                    type: 'wave:openFileResult',
                    id,
                    ok: false,
                    message: `${t('feedback.openFileFailed')}: ${err instanceof Error ? err.message : String(err)}`,
                  },
                  '*',
                );
              }
              return;
            }

            if (type === 'wave:sendMessage') {
              const text = typeof msg.text === 'string' ? msg.text : '';
              try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                  await navigator.clipboard.writeText(text);
                } else {
                  const ta = document.createElement('textarea');
                  ta.value = text;
                  ta.style.position = 'fixed';
                  ta.style.opacity = '0';
                  document.body.appendChild(ta);
                  ta.select();
                  document.execCommand('copy');
                  document.body.removeChild(ta);
                }
                win.postMessage(
                  {
                    type: 'wave:sendMessageResult',
                    id,
                    ok: true,
                    feedback: t('feedback.copied'),
                  },
                  '*',
                );
              } catch (err) {
                win.postMessage(
                  {
                    type: 'wave:sendMessageResult',
                    id,
                    ok: false,
                    error: `${t('feedback.copyFailed')}: ${err instanceof Error ? err.message : String(err)}`,
                  },
                  '*',
                );
              }
              return;
            }

            if (type === 'wave:callTool') {
              const toolName = typeof msg.name === 'string' ? msg.name : '';
              const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
              const currentWs = workspaceRef.current || '';
              const isInitialStateCall =
                toolName === 'app_get_state' ||
                toolName === 'app_runner_state' ||
                toolName === 'app_get_overview';
              const shouldSyncWorkspace =
                Boolean(currentWs) &&
                isInitialStateCall &&
                syncedWorkspaceRef.current !== currentWs;
              if (shouldSyncWorkspace) {
                syncedWorkspaceRef.current = currentWs;
              }
              try {
                const resp = await fetch('wave-ide/api/tool', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    kind,
                    name: toolName,
                    args,
                    workspaceDir: currentWs || undefined,
                    syncWorkspace: shouldSyncWorkspace,
                  }),
                });
                const payload = await resp.json();
                if (!resp.ok && payload && payload.error) {
                  throw new Error(payload.error);
                }
                win.postMessage(
                  {
                    type: 'wave:toolResult',
                    id,
                    result: (payload && payload.result) || {},
                  },
                  '*',
                );
              } catch (err) {
                win.postMessage(
                  {
                    type: 'wave:toolResult',
                    id,
                    result: {
                      isError: true,
                      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
                    },
                  },
                  '*',
                );
              }
            }
          };

          window.addEventListener('message', onMessage);
          return () => window.removeEventListener('message', onMessage);
        }, [tab, panel, t]);

        if (error) {
          return h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '12px',
                height: '100%',
                padding: '24px',
                color: 'var(--dsw-text-secondary, #999)',
                fontSize: '13px',
              },
            },
            h('div', null, `${t('status.loadFailed')}: ${error}`),
            h(
              'button',
              {
                type: 'button',
                onClick: reload,
                style: {
                  padding: '6px 14px',
                  borderRadius: '6px',
                  border: '1px solid var(--dsw-border-default, rgba(128,128,128,0.3))',
                  background: 'transparent',
                  color: 'var(--dsw-text-primary, inherit)',
                  cursor: 'pointer',
                },
              },
              t('status.retry'),
            ),
          );
        }

        if (!html) {
          return h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: '100%',
                color: 'var(--dsw-text-secondary, #999)',
                fontSize: '13px',
              },
            },
            t('status.loading'),
          );
        }

        return h('iframe', {
          key: `${kind}-${reloadTick}`,
          ref: iframeRef,
          srcDoc: html,
          title: t(titleKey),
          style: {
            width: '100%',
            height: '100%',
            border: 'none',
            display: 'block',
            background: 'transparent',
          },
        });
      };
    }

    const UniAppBody = createPanelBody(UNIAPP_KIND, 'uniapp.title');
    const GitLessBody = createPanelBody(GITLESS_KIND, 'gitless.title');
    const UniAppTitle = createTabTitle(WaveUniAppIcon);
    const GitLessTitle = createTabTitle(WaveGitLessIcon);

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'theme'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }));
        const t = ctx.locale.bind(NS);

        ctx.effect(() =>
          ctx.sidebarRightTabs.register({
            id: UNIAPP_ID,
            kind: UNIAPP_KIND,
            keepMounted: true,
            title: () => t('uniapp.title'),
            guide: [
              {
                id: 'open',
                order: 50,
                title: () => t('uniapp.title'),
                description: () => t('uniapp.guideDesc'),
                icon: WaveUniAppIcon,
              },
            ],
          }),
        );

        ctx.effect(() =>
          ctx.sidebarRightTabs.register({
            id: GITLESS_ID,
            kind: GITLESS_KIND,
            keepMounted: true,
            title: () => t('gitless.title'),
            guide: [
              {
                id: 'open',
                order: 51,
                title: () => t('gitless.title'),
                description: () => t('gitless.guideDesc'),
                icon: WaveGitLessIcon,
              },
            ],
          }),
        );

        ctx.effect(() =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: UNIAPP_ID, locale: NS },
              UniAppBody,
            ),
          ),
        );

        ctx.effect(() =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab.title', key: UNIAPP_ID },
              UniAppTitle,
            ),
          ),
        );

        ctx.effect(() =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: GITLESS_ID, locale: NS },
              GitLessBody,
            ),
          ),
        );

        ctx.effect(() =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab.title', key: GITLESS_ID },
              GitLessTitle,
            ),
          ),
        );
      },
    };
  },
});
