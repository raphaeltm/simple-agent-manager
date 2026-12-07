import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, Suspense, useEffect, useRef } from 'react';
import {
  BrowserRouter,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router';

import { AppShell } from './components/AppShell';
import { AuthProvider, useAuth } from './components/AuthProvider';
import { BackgroundFetchIndicator } from './components/BackgroundFetchIndicator';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LibraryPreviewProvider } from './components/library/LibraryPreviewProvider';
import { PageViewTracker } from './components/PageViewTracker';
import { ProtectedRoute } from './components/ProtectedRoute';
import { RouteFallback } from './components/RouteFallback';
import { GlobalAudioProvider } from './contexts/GlobalAudioContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { useQueryScope } from './hooks/useQueryScope';
import { ToastProvider } from './hooks/useToast';
import { lazyNamed, memoizeRouteImport } from './lib/lazy-with-retry';
import { prefetchProjectRoute } from './lib/project-route-prefetch';
import { queryClient } from './lib/query-client';
import { platformCapabilitiesQueryOptions } from './lib/query-options';
import { isProjectChatRoute, isProjectOverviewRoute } from './lib/shell-routes';
// Initial landing set — statically imported per .claude/rules/60-request-io-and-bundle-budgets.md.
// Every other page below is code-split via lazyNamed(). Do NOT add static page imports here.
import { Dashboard } from './pages/Dashboard';
import { Landing } from './pages/Landing';
import { ChatLoadingLayout } from './pages/project-chat/ChatLoadingLayout';
import { LegacyCloudProviderRedirect, SettingsRedirect } from './pages/settings-redirects';

const AccountMap = lazyNamed(() => import('./pages/AccountMap'), 'AccountMap');
// PROTOTYPE ONLY: remove before merging to main (.claude/rules/37-prototype-development.md).
const InboxBatchPrototype = lazyNamed(
  () => import('./pages/inbox-batch-prototype'),
  'InboxBatchPrototype'
);
const Admin = lazyNamed(() => import('./pages/Admin'), 'Admin');
const AdminAIProxy = lazyNamed(() => import('./pages/AdminAIProxy'), 'AdminAIProxy');
const AdminAnalytics = lazyNamed(() => import('./pages/AdminAnalytics'), 'AdminAnalytics');
const AdminComputeQuotas = lazyNamed(
  () => import('./pages/AdminComputeQuotas'),
  'AdminComputeQuotas'
);
const AdminComputeUsage = lazyNamed(() => import('./pages/AdminComputeUsage'), 'AdminComputeUsage');
const AdminCosts = lazyNamed(() => import('./pages/AdminCosts'), 'AdminCosts');
const AdminHealthCost = lazyNamed(() => import('./pages/AdminHealthCost'), 'AdminHealthCost');
const AdminDiagnoses = lazyNamed(() => import('./pages/AdminDiagnoses'), 'AdminDiagnoses');
const AdminApprovals = lazyNamed(() => import('./pages/AdminApprovals'), 'AdminApprovals');
const AdminDiagnosis = lazyNamed(() => import('./pages/AdminDiagnosis'), 'AdminDiagnosis');
const AdminErrors = lazyNamed(() => import('./pages/AdminErrors'), 'AdminErrors');
const AdminInfrastructure = lazyNamed(
  () => import('./pages/AdminInfrastructure'),
  'AdminInfrastructure'
);
const AdminLogs = lazyNamed(() => import('./pages/AdminLogs'), 'AdminLogs');
const AdminOverview = lazyNamed(() => import('./pages/AdminOverview'), 'AdminOverview');
const AdminSettings = lazyNamed(() => import('./pages/AdminSettings'), 'AdminSettings');
const AdminPlatformConfig = lazyNamed(
  () => import('./pages/AdminPlatformConfig'),
  'AdminPlatformConfig'
);
const AdminPlatformCredentials = lazyNamed(
  () => import('./pages/AdminPlatformCredentials'),
  'AdminPlatformCredentials'
);
const AdminProjectEvents = lazyNamed(
  () => import('./pages/AdminProjectEvents'),
  'AdminProjectEvents'
);
const AdminStorage = lazyNamed(() => import('./pages/AdminStorage'), 'AdminStorage');
const AdminStream = lazyNamed(() => import('./pages/AdminStream'), 'AdminStream');
const AdminUsers = lazyNamed(() => import('./pages/AdminUsers'), 'AdminUsers');
const AgentContextPage = lazyNamed(() => import('./pages/AgentContextPage'), 'AgentContextPage');
const Chats = lazyNamed(() => import('./pages/Chats'), 'Chats');
const DeviceAuth = lazyNamed(() => import('./pages/DeviceAuth'), 'DeviceAuth');
const IdeaPage = lazyNamed(() => import('./pages/ideas/IdeaPage'), 'IdeaPage');
const IdeasListPage = lazyNamed(() => import('./pages/ideas/IdeasListPage'), 'IdeasListPage');
const Node = lazyNamed(() => import('./pages/Node'), 'Node');
const Nodes = lazyNamed(() => import('./pages/Nodes'), 'Nodes');
// Start the active child chunk alongside the shell on cold deep links.
const loadProjectShell = memoizeRouteImport(() => import('./pages/Project'));
const loadProjectChat = memoizeRouteImport(() => import('./pages/project-chat'));
const loadProjectSettings = memoizeRouteImport(() => import('./pages/ProjectSettings'));
const loadProjectOverview = memoizeRouteImport(() => import('./pages/project-overview'));
const ProjectShell = lazyNamed(loadProjectShell, 'Project');

/** Start a route chunk's download when the browser is idle (memoized imports make repeats free). */
function preloadWhenIdle(load: () => Promise<unknown>) {
  const run = () => void load().catch(() => undefined);
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run);
  else setTimeout(run, 1);
}
/**
 * The project shell's chunk fallback. On a chat route it is the chat's own loading
 * layout, so the spinner is already where the project and transcript spinners that
 * follow it will be.
 */
function ProjectRouteFallback() {
  const { pathname } = useLocation();
  return isProjectChatRoute(pathname) ? (
    <ChatLoadingLayout testId="route-fallback" />
  ) : (
    <RouteFallback />
  );
}

function Project() {
  const { pathname } = useLocation();
  const queryScope = useQueryScope();
  const projectId = useParams<{ id: string }>().id;
  // Read the path when the project changes, not on every in-project navigation: this route
  // element stays mounted across projects, and a session switch inside one project is read
  // by the chat page that is already mounted.
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  useEffect(() => {
    if (projectId) prefetchProjectRoute(queryClient, queryScope, pathnameRef.current);
  }, [projectId, queryScope]);
  void loadProjectShell().catch(() => undefined);
  if (/\/settings(?:\/|$)/.test(pathname)) {
    void loadProjectSettings().catch(() => undefined);
  } else if (isProjectChatRoute(pathname)) {
    void loadProjectChat().catch(() => undefined);
  } else if (isProjectOverviewRoute(pathname)) {
    void loadProjectOverview().catch(() => undefined);
    // Chat is one tap from the landing page: fetch its chunk once the Overview's is under way.
    preloadWhenIdle(loadProjectChat);
  }
  return <ProjectShell />;
}
const ProjectChat = lazyNamed(loadProjectChat, 'ProjectChat');
const ProjectActivity = lazyNamed(() => import('./pages/ProjectActivity'), 'ProjectActivity');
const ProjectOverview = lazyNamed(loadProjectOverview, 'ProjectOverview');
const ProjectInsights = lazyNamed(() => import('./pages/insights'), 'ProjectInsights');
const InsightsFlowTab = lazyNamed(() => import('./pages/insights/FlowTab'), 'FlowTab');
const InsightsAgentSetupsTab = lazyNamed(
  () => import('./pages/insights/AgentSetupsTab'),
  'AgentSetupsTab'
);
const InsightsAccountsTab = lazyNamed(() => import('./pages/insights/AccountsTab'), 'AccountsTab');
const InsightsPeopleTab = lazyNamed(() => import('./pages/insights/PeopleTab'), 'PeopleTab');
const ProjectAgentChat = lazyNamed(() => import('./pages/ProjectAgentChat'), 'ProjectAgentChat');
const ProjectCreate = lazyNamed(() => import('./pages/ProjectCreate'), 'ProjectCreate');
const ProjectDeploymentEnvironmentDetail = lazyNamed(
  () => import('./pages/ProjectDeploymentEnvironmentDetail'),
  'ProjectDeploymentEnvironmentDetail'
);
const ProjectDeployments = lazyNamed(
  () => import('./pages/ProjectDeployments'),
  'ProjectDeployments'
);
const ProjectComments = lazyNamed(() => import('./pages/ProjectComments'), 'ProjectComments');
const ProjectCommentReader = lazyNamed(
  () => import('./pages/comment-reader'),
  'ProjectCommentReader'
);
const ProjectFiles = lazyNamed(() => import('./pages/ProjectFiles'), 'ProjectFiles');
const ProjectInvite = lazyNamed(() => import('./pages/ProjectInvite'), 'ProjectInvite');
const ProjectLibrary = lazyNamed(() => import('./pages/ProjectLibrary'), 'ProjectLibrary');
const Inbox = lazyNamed(() => import('./pages/inbox'), 'Inbox');
const ProjectInbox = lazyNamed(() => import('./pages/inbox'), 'ProjectInbox');
const ProjectProfiles = lazyNamed(() => import('./pages/ProjectProfiles'), 'ProjectProfiles');
const Projects = lazyNamed(() => import('./pages/Projects'), 'Projects');
const ProjectSettings = lazyNamed(loadProjectSettings, 'ProjectSettings');
const ProjectSettingsAccess = lazyNamed(loadProjectSettings, 'ProjectSettingsAccess');
const ProjectSettingsAgents = lazyNamed(loadProjectSettings, 'ProjectSettingsAgents');
const ProjectSettingsAccounts = lazyNamed(loadProjectSettings, 'ProjectSettingsAccounts');
const ProjectSettingsDeploy = lazyNamed(loadProjectSettings, 'ProjectSettingsDeploy');
const ProjectSettingsGeneral = lazyNamed(loadProjectSettings, 'ProjectSettingsGeneral');
const ProjectSettingsIndexRedirect = lazyNamed(loadProjectSettings, 'ProjectSettingsIndexRedirect');
const ProjectSettingsInfrastructure = lazyNamed(
  loadProjectSettings,
  'ProjectSettingsInfrastructure'
);
const ProjectSettingsRuntime = lazyNamed(loadProjectSettings, 'ProjectSettingsRuntime');
const ProjectSkills = lazyNamed(() => import('./pages/ProjectSkills'), 'ProjectSkills');
const AutomationOverview = lazyNamed(
  () => import('./pages/automation/AutomationOverview'),
  'AutomationOverview'
);
const AutomationEditor = lazyNamed(
  () => import('./pages/automation/AutomationEditor'),
  'AutomationEditor'
);
const AutomationDetail = lazyNamed(
  () => import('./pages/automation/AutomationDetail'),
  'AutomationDetail'
);
const AutomationHistory = lazyNamed(
  () => import('./pages/automation/AutomationHistory'),
  'AutomationHistory'
);
const AutomationBehind = lazyNamed(
  () => import('./pages/automation/AutomationBehind'),
  'AutomationBehind'
);
const WorkflowRuns = lazyNamed(
  () => import('./pages/automation/workflows/WorkflowRuns'),
  'WorkflowRuns'
);
const WorkflowRunPage = lazyNamed(
  () => import('./pages/automation/workflows/WorkflowRunPage'),
  'WorkflowRunPage'
);
const LegacyEventsRedirect = lazyNamed(
  () => import('./pages/automation/redirects'),
  'LegacyEventsRedirect'
);
const LegacyTriggersRedirect = lazyNamed(
  () => import('./pages/automation/redirects'),
  'LegacyTriggersRedirect'
);
const LegacyTriggerDetailRedirect = lazyNamed(
  () => import('./pages/automation/redirects'),
  'LegacyTriggerDetailRedirect'
);
const Sam = lazyNamed(() => import('./pages/Sam'), 'Sam');
const Settings = lazyNamed(() => import('./pages/Settings'), 'Settings');
const SettingsAgents = lazyNamed(() => import('./pages/SettingsAgents'), 'SettingsAgents');
const ConnectorConsent = lazyNamed(() => import('./pages/ConnectorConsent'), 'ConnectorConsent');
const SettingsApiTokens = lazyNamed(() => import('./pages/SettingsApiTokens'), 'SettingsApiTokens');
const SettingsComputeUsage = lazyNamed(
  () => import('./pages/SettingsComputeUsage'),
  'SettingsComputeUsage'
);
const SettingsMcpServers = lazyNamed(
  () => import('./pages/SettingsMcpServers'),
  'SettingsMcpServers'
);
const SettingsCredentials = lazyNamed(
  () => import('./pages/SettingsCredentials'),
  'SettingsCredentials'
);
const SettingsGitHub = lazyNamed(() => import('./pages/SettingsGitHub'), 'SettingsGitHub');
const SettingsInfrastructure = lazyNamed(
  () => import('./pages/SettingsInfrastructure'),
  'SettingsInfrastructure'
);
const SettingsNotifications = lazyNamed(
  () => import('./pages/SettingsNotifications'),
  'SettingsNotifications'
);
const Setup = lazyNamed(() => import('./pages/Setup'), 'Setup');
const TaskRedirect = lazyNamed(() => import('./pages/TaskRedirect'), 'TaskRedirect');
const Tools = lazyNamed(() => import('./pages/Tools'), 'Tools');
const ToolsCli = lazyNamed(() => import('./pages/ToolsCli'), 'ToolsCli');
const RetiredTrial = lazyNamed(() => import('./pages/RetiredTrial'), 'RetiredTrial');
const UiStandards = lazyNamed(() => import('./pages/UiStandards'), 'UiStandards');
const Workspace = lazyNamed(() => import('./pages/workspace'), 'Workspace');

/**
 * Wrap a code-split route element in its own Suspense boundary.
 *
 * The boundary is per route (not one shared boundary around `<Routes>`) so a chunk
 * fetch can only ever replace that route's own slot. Parent layouts — `AppShell`, the
 * `Project` shell — stay mounted, satisfying
 * `.claude/rules/48-stale-while-revalidate-ui.md`: a fallback must never unmount
 * already-rendered content.
 */
function page(element: ReactNode, fallback: ReactNode = <RouteFallback />) {
  return <Suspense fallback={fallback}>{element}</Suspense>;
}

function ProtectedLayout() {
  return (
    <ProtectedRoute>
      {/* Library references open over the page that made them, not on the Library. */}
      <LibraryPreviewProvider>
        <AppShell>
          <Outlet />
        </AppShell>
      </LibraryPreviewProvider>
    </ProtectedRoute>
  );
}

function SuperadminRoute({ children }: { children: ReactNode }) {
  const { isSuperadmin } = useAuth();

  if (!isSuperadmin) {
    return <Navigate to="/dashboard" replace />;
  }

  return <>{children}</>;
}

export const DEV_ONLY_ROUTE_PATHS = ['/__test/error-boundary', '/ui-standards'] as const;

/** TEMP audit-only harness — forces ErrorBoundary crash screen for Playwright review. Reverted after use. */
function ErrorBoundaryAuditHarness(): never {
  throw new Error('Audit-forced crash: ' + 'x'.repeat(180));
}

export function devOnlyRoutesEnabled() {
  return import.meta.env.DEV || import.meta.env.MODE === 'test';
}

export default function App() {
  const showDevOnlyRoutes = devOnlyRoutesEnabled();
  // Which platform services this installation has (public, cached for minutes). Fetched once at
  // start so composers and model settings rarely wait on it; until it answers every service is
  // assumed present (hooks/usePlatformCapabilities.ts).
  useEffect(() => {
    void queryClient.prefetchQuery(platformCapabilitiesQueryOptions());
  }, []);

  return (
    <ErrorBoundary>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <BackgroundFetchIndicator />
          <AuthProvider>
            <ToastProvider>
              <GlobalAudioProvider>
                <BrowserRouter>
                  <PageViewTracker />
                  <Routes>
                    {/* Public routes */}
                    <Route path="/" element={<Landing />} />
                    {/* Retired anonymous trials: stale links go to the self-hosting guide */}
                    <Route path="/try/*" element={page(<RetiredTrial />)} />
                    <Route path="/oauth/consent" element={page(<ConnectorConsent />)} />
                    <Route path="/device" element={page(<DeviceAuth />)} />
                    <Route path="/setup" element={page(<Setup />)} />
                    <Route path="/prototype/inbox-batch" element={page(<InboxBatchPrototype />)} />
                    {showDevOnlyRoutes && (
                      <>
                        <Route
                          path="/__test/error-boundary"
                          element={<ErrorBoundaryAuditHarness />}
                        />
                      </>
                    )}
                    {/* Protected routes with AppShell (persistent navigation) */}
                    <Route element={<ProtectedLayout />}>
                      <Route path="/dashboard" element={<Dashboard />} />
                      <Route path="/sam" element={page(<Sam />)} />
                      <Route path="/inbox" element={page(<Inbox />)} />
                      <Route path="/chats" element={page(<Chats />)} />
                      <Route path="/projects" element={page(<Projects />)} />
                      <Route path="/projects/new" element={page(<ProjectCreate />)} />
                      <Route path="/projects/invite/:token" element={page(<ProjectInvite />)} />

                      {/* Project detail — shell with sub-routes */}
                      <Route
                        path="/projects/:id"
                        element={page(<Project />, <ProjectRouteFallback />)}
                      >
                        {/* Opening a project lands on its Overview (inbox slice F2); chat is one tap away. */}
                        <Route index element={<Navigate to="overview" replace />} />
                        <Route path="overview" element={page(<ProjectOverview />)} />
                        <Route path="insights" element={page(<ProjectInsights />)}>
                          <Route index element={<Navigate to="flow" replace />} />
                          <Route path="flow" element={page(<InsightsFlowTab />)} />
                          <Route path="agent-setups" element={page(<InsightsAgentSetupsTab />)} />
                          <Route path="accounts" element={page(<InsightsAccountsTab />)} />
                          <Route path="people" element={page(<InsightsPeopleTab />)} />
                        </Route>
                        <Route
                          path="chat"
                          element={page(
                            <ProjectChat />,
                            <ChatLoadingLayout testId="chat-route-fallback" />
                          )}
                        />
                        <Route
                          path="chat/:sessionId"
                          element={page(
                            <ProjectChat />,
                            <ChatLoadingLayout testId="chat-route-fallback" />
                          )}
                        />
                        <Route path="agent" element={page(<ProjectAgentChat />)} />
                        <Route path="library" element={page(<ProjectLibrary />)} />
                        <Route path="comments" element={page(<ProjectComments />)} />
                        <Route
                          path="comments/:sessionId/:threadId"
                          element={page(<ProjectCommentReader />)}
                        />
                        <Route path="files" element={page(<ProjectFiles />)} />
                        <Route path="ideas" element={page(<IdeasListPage />)} />
                        <Route path="deployments" element={page(<ProjectDeployments />)} />
                        <Route
                          path="deployments/:envId"
                          element={page(<ProjectDeploymentEnvironmentDetail />)}
                        />
                        <Route path="agent-context" element={page(<AgentContextPage />)} />
                        <Route
                          path="knowledge"
                          element={<Navigate to="../agent-context" replace />}
                        />
                        <Route path="ideas/:taskId" element={page(<IdeaPage />)} />
                        <Route path="tasks" element={<Navigate to="../ideas" replace />} />
                        <Route path="tasks/:taskId" element={page(<TaskRedirect />)} />
                        <Route path="settings" element={page(<ProjectSettings />)}>
                          <Route index element={page(<ProjectSettingsIndexRedirect />)} />
                          <Route path="general" element={page(<ProjectSettingsGeneral />)} />
                          <Route path="access" element={page(<ProjectSettingsAccess />)} />
                          <Route path="accounts" element={page(<ProjectSettingsAccounts />)} />
                          <Route
                            path="connections"
                            element={<SettingsRedirect to="../accounts" />}
                          />
                          <Route path="agents" element={page(<ProjectSettingsAgents />)} />
                          <Route
                            path="infrastructure"
                            element={page(<ProjectSettingsInfrastructure />)}
                          />
                          <Route path="runtime" element={page(<ProjectSettingsRuntime />)} />
                          <Route path="deploy" element={page(<ProjectSettingsDeploy />)} />
                        </Route>
                        <Route path="activity" element={page(<ProjectActivity />)} />
                        <Route path="inbox" element={page(<ProjectInbox />)} />
                        {/* The project Notifications page became the inbox's Updates chip. */}
                        <Route
                          path="notifications"
                          element={<Navigate to="../inbox?filter=updates" replace />}
                        />
                        <Route path="automation" element={page(<AutomationOverview />)} />
                        <Route path="automation/new" element={page(<AutomationEditor />)} />
                        <Route path="automation/history" element={page(<AutomationHistory />)} />
                        <Route path="automation/behind" element={page(<AutomationBehind />)} />
                        <Route path="automation/workflows" element={page(<WorkflowRuns />)} />
                        <Route
                          path="automation/workflows/:runId"
                          element={page(<WorkflowRunPage />)}
                        />
                        <Route
                          path="automation/:kind/:automationId"
                          element={page(<AutomationDetail />)}
                        />
                        <Route
                          path="automation/:kind/:automationId/edit"
                          element={page(<AutomationEditor />)}
                        />
                        {/* The pages Automation replaced; the API still links to triggers/:id. */}
                        <Route path="events" element={page(<LegacyEventsRedirect />)} />
                        <Route path="triggers" element={page(<LegacyTriggersRedirect />)} />
                        <Route
                          path="triggers/:triggerId"
                          element={page(<LegacyTriggerDetailRedirect />)}
                        />
                        <Route path="profiles" element={page(<ProjectProfiles />)} />
                        <Route path="skills" element={page(<ProjectSkills />)} />
                      </Route>

                      <Route path="/nodes" element={page(<Nodes />)} />
                      <Route path="/nodes/:id" element={page(<Node />)} />
                      {/* The Workspaces list and manual create form were removed; old links land on Infrastructure. */}
                      <Route path="/workspaces" element={<Navigate to="/nodes" replace />} />
                      <Route path="/workspaces/new" element={<Navigate to="/nodes" replace />} />
                      <Route path="/settings" element={page(<Settings />)}>
                        <Route index element={<Navigate to="agents" replace />} />
                        <Route path="agents" element={page(<SettingsAgents />)} />
                        <Route path="infrastructure" element={page(<SettingsInfrastructure />)} />
                        <Route path="github" element={page(<SettingsGitHub />)} />
                        <Route path="mcp-servers" element={page(<SettingsMcpServers />)} />
                        {/* Former tabs, folded into Agents and Infrastructure. */}
                        <Route path="cloud-provider" element={<LegacyCloudProviderRedirect />} />
                        <Route
                          path="connections"
                          element={<SettingsRedirect to="/settings/agents" />}
                        />
                        <Route
                          path="agent-keys"
                          element={<SettingsRedirect to="/settings/agents" />}
                        />
                        <Route
                          path="agent-config"
                          element={<SettingsRedirect to="/settings/agents" />}
                        />
                        <Route path="notifications" element={page(<SettingsNotifications />)} />
                        <Route path="usage" element={page(<SettingsComputeUsage />)} />
                        <Route path="access" element={page(<SettingsApiTokens />)} />
                        <Route path="api-tokens" element={<Navigate to="../access" replace />} />
                        <Route path="advanced" element={page(<SettingsCredentials />)} />
                        <Route path="credentials" element={<Navigate to="../advanced" replace />} />
                      </Route>
                      <Route path="/account-map" element={page(<AccountMap />)} />
                      <Route path="/tools" element={page(<Tools />)} />
                      <Route path="/tools/cli" element={page(<ToolsCli />)} />
                      {showDevOnlyRoutes && (
                        <Route path="/ui-standards" element={page(<UiStandards />)} />
                      )}
                      <Route
                        path="/admin"
                        element={<SuperadminRoute>{page(<Admin />)}</SuperadminRoute>}
                      >
                        <Route index element={<Navigate to="users" replace />} />
                        <Route path="users" element={page(<AdminUsers />)} />
                        <Route path="settings" element={page(<AdminSettings />)} />
                        <Route path="integrations" element={page(<AdminPlatformConfig />)} />
                        <Route path="credentials" element={page(<AdminPlatformCredentials />)} />
                        <Route path="infrastructure" element={page(<AdminInfrastructure />)} />
                        <Route path="storage" element={page(<AdminStorage />)} />
                        <Route path="ai-proxy" element={page(<AdminAIProxy />)} />
                        <Route path="health-cost" element={page(<AdminHealthCost />)} />
                        <Route path="costs" element={page(<AdminCosts />)} />
                        <Route path="usage" element={page(<AdminComputeUsage />)} />
                        <Route path="quotas" element={page(<AdminComputeQuotas />)} />
                        <Route path="errors" element={page(<AdminErrors />)} />
                        <Route path="diagnoses" element={page(<AdminDiagnoses />)} />
                        <Route path="diagnoses/:runId" element={page(<AdminDiagnosis />)} />
                        <Route path="approvals" element={page(<AdminApprovals />)} />
                        <Route path="overview" element={page(<AdminOverview />)} />
                        <Route path="project-events" element={page(<AdminProjectEvents />)} />
                        <Route path="logs" element={page(<AdminLogs />)} />
                        <Route path="stream" element={page(<AdminStream />)} />
                        <Route path="analytics" element={page(<AdminAnalytics />)} />
                      </Route>
                    </Route>

                    {/* Workspace — NO AppShell (full-width terminal) */}
                    <Route
                      path="/workspaces/:id"
                      element={<ProtectedRoute>{page(<Workspace />)}</ProtectedRoute>}
                    />

                    {/* Fallback */}
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </BrowserRouter>
              </GlobalAudioProvider>
            </ToastProvider>
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
