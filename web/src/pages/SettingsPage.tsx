import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Menu } from 'lucide-react';
import { toast } from 'sonner';

import { SettingsNav } from '../components/settings/SettingsNav';
import { ClaudeProviderSection } from '../components/settings/ClaudeProviderSection';
import { ProfileSection } from '../components/settings/ProfileSection';
import { PreferencesSection } from '../components/settings/PreferencesSection';
import { SecuritySection } from '../components/settings/SecuritySection';
import { AboutSection } from '../components/settings/AboutSection';
import { AppearanceSection } from '../components/settings/AppearanceSection';
import { MainAgentIdentitySection } from '../components/settings/MainAgentIdentitySection';
import { MainAgentCapabilitiesSection } from '../components/settings/MainAgentCapabilitiesSection';
import {
  HostIntegrationSettingsSection,
  SystemSettingsSection,
} from '../components/settings/SystemSettingsSection';
import { UserChannelsSection } from '../components/settings/UserChannelsSection';
import { MonitorPage } from './MonitorPage';
import type { SettingsTab } from '../components/settings/types';

const VALID_TABS: SettingsTab[] = [
  'claude',
  'appearance',
  'system',
  'main-agent',
  'host-integration',
  'profile',
  'preferences',
  'my-channels',
  'security',
  'about',
  'monitor',
];
const FULLPAGE_TABS: SettingsTab[] = ['monitor'];

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [navOpen, setNavOpen] = useState(false);

  const rawTabValue = searchParams.get('tab');
  const rawTab = rawTabValue as SettingsTab | null;

  const activeTab = useMemo((): SettingsTab => {
    const raw = rawTab;
    if (raw && VALID_TABS.includes(raw)) return raw;
    return 'claude';
  }, [rawTab]);

  const handleTabChange = useCallback(
    (tab: SettingsTab) => {
      setNavOpen(false);
      setSearchParams({ tab }, { replace: true });
    },
    [setSearchParams],
  );

  const sectionTitle: Record<SettingsTab, string> = {
    claude: '模型配置',
    appearance: '常规与品牌',
    system: '运行与容量',
    'main-agent': '主 CKQClaw',
    'host-integration': '宿主机集成',
    profile: '个人资料',
    preferences: '常规',
    'my-channels': '消息渠道',
    security: '安全与设备',
    about: '关于',
    monitor: '运行状态',
  };

  const sectionDescription: Partial<Record<SettingsTab, string>> = {
    'main-agent':
      '管理主智能体的头像、系统附加能力、宿主机配置继承和上下文压缩策略。',
    'host-integration': '管理宿主机 Claude 目录的来源。',
  };

  return (
    <div
      data-settings-page="true"
      className="min-h-full bg-background lg:flex lg:items-start"
    >
      {/* Mobile header */}
      <div className="lg:hidden sticky top-0 z-10 flex items-center bg-background border-b border-border px-4 h-12">
        <button
          onClick={() => setNavOpen(true)}
          className="-ml-2 flex size-11 items-center justify-center rounded-lg transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label="打开导航"
        >
          <Menu className="w-5 h-5 text-muted-foreground" />
        </button>
        <span className="ml-3 text-sm font-semibold text-foreground truncate">
          {sectionTitle[activeTab]}
        </span>
      </div>

      <SettingsNav
        activeTab={activeTab}
        onTabChange={handleTabChange}
        open={navOpen}
        onOpenChange={setNavOpen}
      />

      <div data-settings-content="true" className="min-w-0 flex-1">
        {FULLPAGE_TABS.includes(activeTab) ? (
          <>{activeTab === 'monitor' && <MonitorPage />}</>
        ) : (
          <div className="px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
            <div className="mx-auto max-w-6xl">
              <header className="mb-6">
                <h1 className="text-2xl font-bold text-foreground">
                  {sectionTitle[activeTab]}
                </h1>
                {sectionDescription[activeTab] && (
                  <p className="mt-2 max-w-3xl text-sm leading-6 text-muted-foreground">
                    {sectionDescription[activeTab]}
                  </p>
                )}
              </header>

              {activeTab === 'system' ? (
                <SystemSettingsSection />
              ) : activeTab === 'main-agent' ||
                activeTab === 'host-integration' ? (
                <div>
                  {activeTab === 'main-agent' && <MainAgentIdentitySection />}
                  {activeTab === 'main-agent' && (
                    <MainAgentCapabilitiesSection />
                  )}
                  <div className={activeTab === 'main-agent' ? 'pt-6' : ''}>
                    <HostIntegrationSettingsSection
                      scope={activeTab === 'main-agent' ? 'main-agent' : 'host'}
                    />
                  </div>
                </div>
              ) : (
                <>
                  {activeTab === 'claude' && (
                    <div className="space-y-8">
                      <ClaudeProviderSection
                        setNotice={(message) =>
                          message && toast.success(message)
                        }
                        setError={(message) => message && toast.error(message)}
                      />
                    </div>
                  )}
                  {activeTab === 'appearance' && <AppearanceSection />}
                  {activeTab === 'profile' && <ProfileSection />}
                  {activeTab === 'preferences' && <PreferencesSection />}
                  {activeTab === 'my-channels' && <UserChannelsSection />}
                  {activeTab === 'security' && <SecuritySection />}
                  {activeTab === 'about' && <AboutSection />}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
