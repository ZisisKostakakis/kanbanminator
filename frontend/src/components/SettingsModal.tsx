import { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { 
  fetchConfig, 
  fetchRepoStatus, 
  updateSyncConfig,
  fetchQuickReplies,
  createQuickReply,
  updateQuickReply,
  deleteQuickReply,
  logout,
  updateSettings as apiUpdateSettings,
  fetchBitbucketStatus,
  getBitbucketConnectUrl,
  disconnectBitbucket,
  type BitbucketStatus,
} from '../api';
import type { AppConfig, RepoStatusMap, QuickReply } from '../types';
import { 
  requestNotificationPermission, 
  isNotificationSupported, 
  getNotificationPermission 
} from '../utils/notifications';

type TabId = 'sync' | 'repositories' | 'quick-replies' | 'display' | 'account';

export function SettingsModal() {
  const {
    isSettingsOpen,
    setSettingsOpen,
    settings,
    updateSettings,
    syncStatus,
    refreshSyncStatus,
  } = useApp();
  const { user } = useAuth();
  const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';

  const [activeTab, setActiveTab] = useState<TabId>('sync');
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [repoStatus, setRepoStatus] = useState<RepoStatusMap>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  // Local state for editing
  const [syncEnabled, setSyncEnabled] = useState(settings.sync_enabled);
  const [syncInterval, setSyncInterval] = useState(settings.sync_interval_minutes);
  const [statusPollInterval, setStatusPollInterval] = useState(settings.status_poll_interval_seconds);
  const [selectedRepos, setSelectedRepos] = useState<string[]>(settings.repositories);
  
  // Quick replies state
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [editingReply, setEditingReply] = useState<QuickReply | null>(null);
  const [newReplyLabel, setNewReplyLabel] = useState('');
  const [newReplyMessage, setNewReplyMessage] = useState('');
  const [newReplyAction, setNewReplyAction] = useState<'reply_only' | 'reply_and_resolve'>('reply_only');
  
  // Notifications state
  const [notificationsEnabled, setNotificationsEnabled] = useState(settings.notifications_enabled);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>('default');
  
  // Bitbucket connection state
  const [bitbucketStatus, setBitbucketStatus] = useState<BitbucketStatus | null>(null);
  const [connectingBitbucket, setConnectingBitbucket] = useState(false);

  useEffect(() => {
    if (isSettingsOpen) {
      loadConfig();
      loadQuickReplies();
      loadBitbucketStatus();
      setSyncEnabled(settings.sync_enabled);
      setSyncInterval(settings.sync_interval_minutes);
      setStatusPollInterval(settings.status_poll_interval_seconds);
      setSelectedRepos(settings.repositories);
      setNotificationsEnabled(settings.notifications_enabled);
      setNotificationPermission(getNotificationPermission());
    }
  }, [isSettingsOpen, settings]);
  
  const loadBitbucketStatus = async () => {
    try {
      const status = await fetchBitbucketStatus();
      setBitbucketStatus(status);
    } catch (e) {
      console.error('Failed to load Bitbucket status:', e);
    }
  };
  
  const handleConnectBitbucket = async () => {
    setConnectingBitbucket(true);
    try {
      const authUrl = await getBitbucketConnectUrl();
      window.location.href = authUrl;
    } catch (e) {
      console.error('Failed to get Bitbucket connect URL:', e);
      setConnectingBitbucket(false);
    }
  };
  
  const handleDisconnectBitbucket = async () => {
    if (!confirm('Are you sure you want to disconnect your Bitbucket account?')) return;
    
    setConnectingBitbucket(true);
    try {
      await disconnectBitbucket();
      await loadBitbucketStatus();
    } catch (e) {
      console.error('Failed to disconnect Bitbucket:', e);
    } finally {
      setConnectingBitbucket(false);
    }
  };

  const loadQuickReplies = async () => {
    try {
      const replies = await fetchQuickReplies();
      setQuickReplies(replies);
    } catch (e) {
      console.error('Failed to load quick replies:', e);
    }
  };

  const handleAddQuickReply = async () => {
    if (!newReplyLabel.trim() || !newReplyMessage.trim()) return;
    
    setSaving(true);
    try {
      const newReply = await createQuickReply({
        label: newReplyLabel.trim(),
        message: newReplyMessage.trim(),
        action: newReplyAction,
        order: quickReplies.length,
      });
      setQuickReplies([...quickReplies, newReply]);
      setNewReplyLabel('');
      setNewReplyMessage('');
      setNewReplyAction('reply_only');
    } catch (e) {
      console.error('Failed to create quick reply:', e);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateQuickReply = async (reply: QuickReply) => {
    setSaving(true);
    try {
      const updated = await updateQuickReply(reply.id, {
        label: reply.label,
        message: reply.message,
        action: reply.action,
      });
      setQuickReplies(quickReplies.map(r => r.id === updated.id ? updated : r));
      setEditingReply(null);
    } catch (e) {
      console.error('Failed to update quick reply:', e);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteQuickReply = async (id: string) => {
    setSaving(true);
    try {
      await deleteQuickReply(id);
      setQuickReplies(quickReplies.filter(r => r.id !== id));
    } catch (e) {
      console.error('Failed to delete quick reply:', e);
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    window.location.href = '/login';
  };

  const handleToggleNotifications = async () => {
    if (!notificationsEnabled) {
      // Enabling notifications - request permission first
      const granted = await requestNotificationPermission();
      if (granted) {
        setNotificationsEnabled(true);
        setNotificationPermission('granted');
        await updateSettings({ notifications_enabled: true });
      } else {
        setNotificationPermission(getNotificationPermission());
      }
    } else {
      // Disabling notifications
      setNotificationsEnabled(false);
      await updateSettings({ notifications_enabled: false });
    }
  };

  const loadConfig = async () => {
    setLoading(true);
    try {
      const [configData, statusData] = await Promise.all([
        fetchConfig(),
        fetchRepoStatus().catch(() => ({})),
      ]);
      setConfig(configData);
      setRepoStatus(statusData);
    } catch (e) {
      console.error('Failed to load config:', e);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveSyncSettings = async () => {
    setSaving(true);
    try {
      await updateSyncConfig({
        sync_enabled: syncEnabled,
        sync_interval_minutes: syncInterval,
      });
      await updateSettings({
        sync_enabled: syncEnabled,
        sync_interval_minutes: syncInterval,
        status_poll_interval_seconds: statusPollInterval,
      });
      await refreshSyncStatus();
    } catch (e) {
      console.error('Failed to save sync settings:', e);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRepoSettings = async () => {
    setSaving(true);
    try {
      await updateSettings({ repositories: selectedRepos });
    } catch (e) {
      console.error('Failed to save repo settings:', e);
    } finally {
      setSaving(false);
    }
  };

  const toggleRepo = (repo: string) => {
    if (selectedRepos.includes(repo)) {
      setSelectedRepos(selectedRepos.filter(r => r !== repo));
    } else {
      setSelectedRepos([...selectedRepos, repo]);
    }
  };

  if (!isSettingsOpen) return null;

  const tabs: { id: TabId; label: string; icon: JSX.Element }[] = [
    {
      id: 'sync',
      label: 'Sync',
      icon: (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
        </svg>
      ),
    },
    {
      id: 'repositories',
      label: 'Repositories',
      icon: (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
        </svg>
      ),
    },
    {
      id: 'quick-replies',
      label: 'Quick Replies',
      icon: (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
        </svg>
      ),
    },
    {
      id: 'display',
      label: 'Display',
      icon: (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
        </svg>
      ),
    },
    {
      id: 'account',
      label: 'Account',
      icon: (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
        </svg>
      ),
    },
  ];

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50 p-4"
      style={{ background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(4px)' }}
      onClick={() => setSettingsOpen(false)}
    >
      <div
        className="w-full max-w-2xl h-[85vh] min-h-[520px] overflow-hidden flex flex-col rounded-2xl animate-fadeIn"
        style={{ 
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 24px 48px rgba(0, 0, 0, 0.4)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div 
          className="flex items-center justify-between p-5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
            Settings
          </h2>
          <button
            onClick={() => setSettingsOpen(false)}
            className="p-2 rounded-lg hover:bg-white/5"
            style={{ color: 'var(--text-muted)' }}
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Tabs and content */}
        <div className="flex flex-1 overflow-hidden">
          {/* Tab sidebar */}
          <div 
            className="w-48 p-3 flex-shrink-0"
            style={{ borderRight: '1px solid var(--border-subtle)' }}
          >
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium mb-1 transition-all"
                style={{
                  background: activeTab === tab.id ? 'rgba(59, 130, 246, 0.15)' : 'transparent',
                  color: activeTab === tab.id ? '#60a5fa' : 'var(--text-secondary)',
                }}
              >
                {tab.icon}
                {tab.label}
              </button>
            ))}
          </div>

          {/* Tab content */}
          <div className="flex-1 p-5 overflow-y-auto">
            {loading ? (
              <div className="flex items-center justify-center py-12">
                <div className="w-6 h-6 border-2 border-blue-500/30 border-t-blue-500 rounded-full animate-spin" />
              </div>
            ) : (
              <>
                {/* Sync Tab */}
                {activeTab === 'sync' && (
                  <div className="space-y-6">
                    <div>
                      <h3 className="text-sm font-semibold mb-4" style={{ color: 'var(--text-primary)' }}>
                        Auto-Sync Settings
                      </h3>
                      
                      {/* Enable toggle */}
                      <label className="flex items-center justify-between p-4 rounded-lg mb-4" style={{ background: 'var(--bg-tertiary)' }}>
                        <div>
                          <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                            Enable auto-sync
                          </div>
                          <div className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                            Automatically sync with Bitbucket at regular intervals
                          </div>
                        </div>
                        <button
                          onClick={() => setSyncEnabled(!syncEnabled)}
                          className="relative w-11 h-6 rounded-full transition-colors"
                          style={{
                            background: syncEnabled ? '#3b82f6' : 'var(--bg-elevated)',
                          }}
                        >
                          <span
                            className="absolute top-1 left-1 w-4 h-4 rounded-full bg-white transition-transform"
                            style={{
                              transform: syncEnabled ? 'translateX(20px)' : 'translateX(0)',
                            }}
                          />
                        </button>
                      </label>
                      
                      {/* Interval selector */}
                      <div className="p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                        <div className="text-sm font-medium mb-3" style={{ color: 'var(--text-primary)' }}>
                          Sync interval
                        </div>
                        <div className="flex gap-2">
                          {[1, 5, 10, 30].map((minutes) => (
                            <button
                              key={minutes}
                              onClick={() => setSyncInterval(minutes)}
                              className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
                              style={{
                                background: syncInterval === minutes 
                                  ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)'
                                  : 'var(--bg-elevated)',
                                color: syncInterval === minutes ? 'white' : 'var(--text-secondary)',
                                border: `1px solid ${syncInterval === minutes ? 'transparent' : 'var(--border-default)'}`,
                              }}
                            >
                              {minutes} min
                            </button>
                          ))}
                        </div>
                      </div>
                      
                      {/* Status update interval */}
                      <div className="p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                        <div className="text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
                          Status update interval
                        </div>
                        <div className="text-xs mb-3" style={{ color: 'var(--text-muted)' }}>
                          How often to check for status updates (builds, conflicts, up-to-date status)
                        </div>
                        <div className="flex gap-2 flex-wrap">
                          {[15, 30, 60, 120, 300].map((seconds) => (
                            <button
                              key={seconds}
                              onClick={() => setStatusPollInterval(seconds)}
                              className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
                              style={{
                                background: statusPollInterval === seconds 
                                  ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)'
                                  : 'var(--bg-elevated)',
                                color: statusPollInterval === seconds ? 'white' : 'var(--text-secondary)',
                                border: `1px solid ${statusPollInterval === seconds ? 'transparent' : 'var(--border-default)'}`,
                              }}
                            >
                              {seconds < 60 ? `${seconds}s` : `${seconds / 60}m`}
                            </button>
                          ))}
                        </div>
                      </div>
                      
                      {/* Current status */}
                      {syncStatus && (
                        <div className="mt-4 p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                          <div className="text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
                            Current Status
                          </div>
                          <div className="text-xs space-y-1" style={{ color: 'var(--text-muted)' }}>
                            <div>Status: {syncStatus.is_syncing ? 'Syncing...' : 'Idle'}</div>
                            {syncStatus.last_sync_time && (
                              <div>Last sync: {new Date(syncStatus.last_sync_time).toLocaleString()}</div>
                            )}
                            {syncStatus.next_sync_time && syncStatus.sync_enabled && (
                              <div>Next sync: {new Date(syncStatus.next_sync_time).toLocaleString()}</div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                    
                    <button
                      onClick={handleSaveSyncSettings}
                      disabled={saving}
                      className="w-full py-2.5 text-sm font-semibold rounded-lg transition-all"
                      style={{
                        background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                        color: 'white',
                        opacity: saving ? 0.6 : 1,
                      }}
                    >
                      {saving ? 'Saving...' : 'Save Sync Settings'}
                    </button>
                  </div>
                )}

                {/* Repositories Tab */}
                {activeTab === 'repositories' && (
                  <div className="space-y-6">
                    <div>
                      <h3 className="text-sm font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>
                        Monitored Repositories
                      </h3>
                      <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
                        Select which repositories to sync. Leave empty to use all available.
                      </p>
                      <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                        <span className="inline-block w-2 h-2 rounded-full align-middle mr-1" style={{ background: '#34d399' }} /> = connected
                        {' · '}
                        <span className="inline-block w-2 h-2 rounded-full align-middle mr-1" style={{ background: '#f87171' }} /> = disconnected
                      </p>
                      
                      <div className="space-y-2">
                        {config?.available_repositories.map((repo) => {
                          const status = repoStatus[repo];
                          return (
                            <label
                              key={repo}
                              className="flex items-center justify-between p-3 rounded-lg cursor-pointer transition-all hover:bg-white/5"
                              style={{ background: 'var(--bg-tertiary)' }}
                            >
                              <div className="flex items-center gap-3">
                                <input
                                  type="checkbox"
                                  checked={selectedRepos.length === 0 || selectedRepos.includes(repo)}
                                  onChange={() => toggleRepo(repo)}
                                  className="w-4 h-4 rounded"
                                />
                                <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                                  {repo}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                {status && (
                                  <>
                                    <span
                                      className="w-2 h-2 rounded-full"
                                      style={{
                                        background: status.connected ? '#34d399' : '#f87171',
                                        boxShadow: status.connected ? '0 0 6px rgba(52, 211, 153, 0.5)' : '0 0 6px rgba(248, 113, 113, 0.5)',
                                      }}
                                    />
                                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                      {status.open_prs} PRs
                                    </span>
                                  </>
                                )}
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                    
                    <button
                      onClick={handleSaveRepoSettings}
                      disabled={saving}
                      className="w-full py-2.5 text-sm font-semibold rounded-lg transition-all"
                      style={{
                        background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                        color: 'white',
                        opacity: saving ? 0.6 : 1,
                      }}
                    >
                      {saving ? 'Saving...' : 'Save Repository Settings'}
                    </button>
                  </div>
                )}

                {/* Quick Replies Tab */}
                {activeTab === 'quick-replies' && (
                  <div className="space-y-6">
                    <div>
                      <h3 className="text-sm font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>
                        Quick Replies
                      </h3>
                      <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                        Create quick reply templates to respond to comments with a single click.
                      </p>
                      
                      {/* Existing replies */}
                      <div className="space-y-2 mb-4">
                        {quickReplies.map((reply) => (
                          <div
                            key={reply.id}
                            className="p-3 rounded-lg"
                            style={{ background: 'var(--bg-tertiary)' }}
                          >
                            {editingReply?.id === reply.id ? (
                              <div className="space-y-2">
                                <input
                                  type="text"
                                  value={editingReply.label}
                                  onChange={(e) => setEditingReply({ ...editingReply, label: e.target.value })}
                                  className="w-full px-3 py-2 text-sm rounded-lg"
                                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                                  placeholder="Button label"
                                />
                                <textarea
                                  value={editingReply.message}
                                  onChange={(e) => setEditingReply({ ...editingReply, message: e.target.value })}
                                  className="w-full px-3 py-2 text-sm rounded-lg resize-none"
                                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                                  placeholder="Reply message"
                                  rows={2}
                                />
                                <div className="flex items-center gap-2">
                                  <select
                                    value={editingReply.action}
                                    onChange={(e) => setEditingReply({ ...editingReply, action: e.target.value as 'reply_only' | 'reply_and_resolve' })}
                                    className="flex-1 px-3 py-2 text-sm rounded-lg"
                                    style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                                  >
                                    <option value="reply_only">Reply only</option>
                                    <option value="reply_and_resolve">Reply and resolve</option>
                                  </select>
                                  <button
                                    onClick={() => handleUpdateQuickReply(editingReply)}
                                    className="px-3 py-2 text-sm font-medium rounded-lg"
                                    style={{ background: '#3b82f6', color: 'white' }}
                                  >
                                    Save
                                  </button>
                                  <button
                                    onClick={() => setEditingReply(null)}
                                    className="px-3 py-2 text-sm rounded-lg"
                                    style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-start justify-between">
                                <div className="flex-1">
                                  <div className="flex items-center gap-2 mb-1">
                                    <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                                      {reply.label}
                                    </span>
                                    <span
                                      className="text-xs px-2 py-0.5 rounded"
                                      style={{
                                        background: reply.action === 'reply_and_resolve' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(59, 130, 246, 0.15)',
                                        color: reply.action === 'reply_and_resolve' ? '#34d399' : '#60a5fa',
                                      }}
                                    >
                                      {reply.action === 'reply_and_resolve' ? 'Resolves' : 'Reply only'}
                                    </span>
                                  </div>
                                  <p className="text-xs line-clamp-2" style={{ color: 'var(--text-muted)' }}>
                                    {reply.message}
                                  </p>
                                </div>
                                <div className="flex items-center gap-1 ml-2">
                                  <button
                                    onClick={() => setEditingReply(reply)}
                                    className="p-1.5 rounded hover:bg-white/10"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                  </button>
                                  <button
                                    onClick={() => handleDeleteQuickReply(reply.id)}
                                    className="p-1.5 rounded hover:bg-red-500/20"
                                    style={{ color: '#f87171' }}
                                  >
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                      
                      {/* Add new reply */}
                      <div className="p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)', border: '1px dashed var(--border-default)' }}>
                        <div className="text-sm font-medium mb-3" style={{ color: 'var(--text-primary)' }}>
                          Add New Quick Reply
                        </div>
                        <div className="space-y-2">
                          <input
                            type="text"
                            value={newReplyLabel}
                            onChange={(e) => setNewReplyLabel(e.target.value)}
                            className="w-full px-3 py-2 text-sm rounded-lg"
                            style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                            placeholder="Button label (e.g., 'Thanks!')"
                          />
                          <textarea
                            value={newReplyMessage}
                            onChange={(e) => setNewReplyMessage(e.target.value)}
                            className="w-full px-3 py-2 text-sm rounded-lg resize-none"
                            style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                            placeholder="Reply message..."
                            rows={2}
                          />
                          <div className="flex items-center gap-2">
                            <select
                              value={newReplyAction}
                              onChange={(e) => setNewReplyAction(e.target.value as 'reply_only' | 'reply_and_resolve')}
                              className="flex-1 px-3 py-2 text-sm rounded-lg"
                              style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
                            >
                              <option value="reply_only">Reply only</option>
                              <option value="reply_and_resolve">Reply and resolve</option>
                            </select>
                            <button
                              onClick={handleAddQuickReply}
                              disabled={saving || !newReplyLabel.trim() || !newReplyMessage.trim()}
                              className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
                              style={{
                                background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                                color: 'white',
                                opacity: saving || !newReplyLabel.trim() || !newReplyMessage.trim() ? 0.5 : 1,
                              }}
                            >
                              Add
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Display Tab */}
                {activeTab === 'display' && (
                  <div className="space-y-6">
                    <div>
                      <h3 className="text-sm font-semibold mb-4" style={{ color: 'var(--text-primary)' }}>
                        Display Settings
                      </h3>
                      
                      <div className="p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                        <div className="text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
                          Theme
                        </div>
                        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          Dark theme is currently the only option. Light theme coming soon.
                        </div>
                      </div>
                      
                      {/* Notifications */}
                      <div className="mt-4">
                        <label className="flex items-center justify-between p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                          <div>
                            <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                              Browser Notifications
                            </div>
                            <div className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                              {!isNotificationSupported() ? (
                                'Notifications are not supported in this browser'
                              ) : notificationPermission === 'denied' ? (
                                'Notifications blocked. Please enable in browser settings.'
                              ) : (
                                'Get notified when new comments are synced or tasks complete'
                              )}
                            </div>
                          </div>
                          <button
                            onClick={handleToggleNotifications}
                            disabled={!isNotificationSupported() || notificationPermission === 'denied'}
                            className="relative w-11 h-6 rounded-full transition-colors disabled:opacity-50"
                            style={{
                              background: notificationsEnabled && notificationPermission === 'granted' 
                                ? '#3b82f6' 
                                : 'var(--bg-elevated)',
                            }}
                          >
                            <span
                              className="absolute top-1 left-1 w-4 h-4 rounded-full bg-white transition-transform"
                              style={{
                                transform: notificationsEnabled && notificationPermission === 'granted' 
                                  ? 'translateX(20px)' 
                                  : 'translateX(0)',
                              }}
                            />
                          </button>
                        </label>
                      </div>
                      
                      <div className="mt-4 p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                        <div className="text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
                          Keyboard Shortcuts
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">S</kbd> Sync</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">A</kbd> Accept</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">R</kbd> Reject</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">P</kbd> Approve</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">X</kbd> Selection mode</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">,</kbd> Settings</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">Arrows</kbd> Navigate</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">Enter</kbd> View details</div>
                          <div><kbd className="px-1.5 py-0.5 rounded bg-black/20">Ctrl+Z</kbd> Undo</div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Account Tab */}
                {activeTab === 'account' && (
                  <div className="space-y-6">
                    <div>
                      <h3 className="text-sm font-semibold mb-4" style={{ color: 'var(--text-primary)' }}>
                        Google Account
                      </h3>
                      
                      {user && (
                        <div className="p-4 rounded-lg mb-4" style={{ background: 'var(--bg-tertiary)' }}>
                          <div className="flex items-center gap-3">
                            {user.picture && (
                              <img
                                src={user.picture}
                                alt={user.name}
                                className="w-12 h-12 rounded-full"
                              />
                            )}
                            <div>
                              <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                                {user.name}
                              </div>
                              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                {user.email}
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                    
                    {/* Bitbucket Connection */}
                    {!isDemoMode && (
                      <div>
                        <h3 className="text-sm font-semibold mb-4" style={{ color: 'var(--text-primary)' }}>
                          Bitbucket Connection
                        </h3>

                        <div className="p-4 rounded-lg" style={{ background: 'var(--bg-tertiary)' }}>
                        {bitbucketStatus?.connected ? (
                          <>
                            <div className="flex items-center gap-3 mb-3">
                              <div 
                                className="w-10 h-10 rounded-lg flex items-center justify-center"
                                style={{ background: 'rgba(16, 185, 129, 0.15)' }}
                              >
                                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="#34d399">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                                </svg>
                              </div>
                              <div>
                                <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                                  Connected as {bitbucketStatus.username}
                                </div>
                                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  Your Bitbucket account is linked and ready to sync
                                </div>
                              </div>
                            </div>
                            <button
                              onClick={handleDisconnectBitbucket}
                              disabled={connectingBitbucket}
                              className="w-full py-2 text-sm font-medium rounded-lg transition-all"
                              style={{
                                background: 'var(--bg-elevated)',
                                color: '#f87171',
                                border: '1px solid var(--border-default)',
                                opacity: connectingBitbucket ? 0.6 : 1,
                              }}
                            >
                              {connectingBitbucket ? 'Disconnecting...' : 'Disconnect Bitbucket'}
                            </button>
                          </>
                        ) : bitbucketStatus?.oauth_configured ? (
                          <>
                            <div className="flex items-center gap-3 mb-3">
                              <div 
                                className="w-10 h-10 rounded-lg flex items-center justify-center"
                                style={{ background: 'rgba(251, 191, 36, 0.15)' }}
                              >
                                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="#fbbf24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                </svg>
                              </div>
                              <div>
                                <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                                  Not Connected
                                </div>
                                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  Connect your Bitbucket account to sync PRs and make changes
                                </div>
                              </div>
                            </div>
                            <button
                              onClick={handleConnectBitbucket}
                              disabled={connectingBitbucket}
                              className="w-full py-2.5 text-sm font-semibold rounded-lg transition-all flex items-center justify-center gap-2"
                              style={{
                                background: 'linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%)',
                                color: 'white',
                                opacity: connectingBitbucket ? 0.6 : 1,
                              }}
                            >
                              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M2.65 3C1.85 3 1.24 3.63 1.25 4.42V4.48L3.47 17.78C3.57 18.44 4.13 18.94 4.8 18.94H5L5.16 19H19.05L19.21 18.94H19.42C20.08 18.94 20.65 18.42 20.73 17.76L22.97 4.48C23.03 3.89 22.58 3.35 21.99 3.29C21.94 3.29 21.9 3.29 21.85 3.29L2.65 3M14.88 15.23H9.12L7.73 8.73H16.27L14.88 15.23Z" />
                              </svg>
                              {connectingBitbucket ? 'Connecting...' : 'Connect Bitbucket'}
                            </button>
                          </>
                        ) : (
                          <div className="text-center py-4">
                            <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                              Bitbucket OAuth is not configured on this server.
                              <br />
                              Contact your administrator.
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                    )}

                    {/* Demo Mode Notice */}
                    {isDemoMode && (
                      <div className="p-4 rounded-lg" style={{ background: 'rgba(251, 191, 36, 0.15)', border: '1px solid rgba(251, 191, 36, 0.3)' }}>
                        <div className="flex items-center gap-2 mb-2">
                          <span className="text-xl">🎭</span>
                          <h3 className="text-sm font-semibold" style={{ color: '#fbbf24' }}>Demo Mode</h3>
                        </div>
                        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          You're exploring a fully interactive demo. All data is simulated and no external services are connected.
                        </p>
                      </div>
                    )}

                    {/* Sign Out */}
                    <div className="pt-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                      <button
                        onClick={handleLogout}
                        className="w-full py-2.5 text-sm font-semibold rounded-lg transition-all"
                        style={{
                          background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                          color: 'white',
                        }}
                      >
                        Sign Out
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
