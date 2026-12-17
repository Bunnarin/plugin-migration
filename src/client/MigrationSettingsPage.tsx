import React, { useCallback, useEffect, useState } from 'react';
import { useAPIClient } from '@nocobase/client';
import { Alert, Button, Card, Form, Input, Space, Spin, Switch, Table, Tag, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useTranslation } from 'react-i18next';
// @ts-ignore
import pkg from '../../package.json';

interface SyncSettingRecord {
  collectionName: string;
  enabled: boolean;
}

interface SyncConfigRecord {
  key: string;
  value: string;
}

interface CollectionSummary {
  name: string;
  title?: string;
  isBusiness: boolean;
}

interface TableCollectionRow {
  key: string;
  name: string;
  title: string;
  isBusiness: boolean;
  enabled: boolean;
}

interface TempCredentialStatus {
  active: boolean;
  createdAt: number | null;
  expiresAt: number | null;
  remainingMs: number;
}

interface GeneratedCredentialResponse {
  token: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
}

const DEFAULT_EXCLUDED_SYSTEM_COLLECTIONS = new Set([
  'environmentVariables',
  'authenticators',
  'jobs',
  '__migration_sync_config',
]);

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export const MigrationSettingsPage = () => {
  const api = useAPIClient();
  const { t } = useTranslation([pkg.name, 'client'], { nsMode: 'fallback' });

  const [migrationConfigs, setMigrationConfigs] = useState<SyncConfigRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<Record<string, boolean>>({});
  const [allCollections, setAllCollections] = useState<CollectionSummary[]>([]);
  const [updating, setUpdating] = useState<Record<string, boolean>>({});
  const [pulling, setPulling] = useState(false);
  const [generatingCred, setGeneratingCred] = useState(false);
  const [revokingCred, setRevokingCred] = useState(false);
  const [credentialStatus, setCredentialStatus] = useState<TempCredentialStatus>({
    active: false,
    createdAt: null,
    expiresAt: null,
    remainingMs: 0,
  });
  const [generatedToken, setGeneratedToken] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [isBusiness, setIsBusiness] = useState(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);

  const [form] = Form.useForm<{ prodUrl?: string; pullKey?: string }>();

  const loadInitialData = useCallback(async () => {
    setLoading(true);
    try {
      const [settingsRes, collectionsRes, configRes, credStatusRes] = await Promise.all([
        api.request<{ data: SyncSettingRecord[] }>({
          url: '__migration_sync_settings:list',
          params: { paginate: false },
        }),
        api.request<{ data: CollectionSummary[] }>({
          url: 'sync:listCollections',
        }),
        api.request<{ data: SyncConfigRecord[] }>({
          url: '__migration_sync_config:list',
          params: { paginate: false },
        }),
        api.request<{ data: TempCredentialStatus }>({
          url: 'sync:credentialStatus',
        }),
      ]);

      setAllCollections(collectionsRes.data.data || []);

      const settingsMap: Record<string, boolean> = {};
      (settingsRes.data.data || []).forEach((s) => {
        settingsMap[s.collectionName] = s.enabled;
      });
      setSettings(settingsMap);

      const configs = configRes.data.data || [];
      setMigrationConfigs(configs);
      const prodUrlEntry = configs.find((c) => c.key === 'prodUrl');
      if (prodUrlEntry) {
        form.setFieldsValue({ prodUrl: prodUrlEntry.value });
      }

      if (credStatusRes.data.data) {
        setCredentialStatus(credStatusRes.data.data);
        setNowMs(Date.now());
      }
    } catch (err) {
      console.error(err);
      message.error(t('Failed to load settings'));
    } finally {
      setLoading(false);
    }
  }, [api, form, t]);

  useEffect(() => {
    loadInitialData();
  }, [loadInitialData]);

  useEffect(() => {
    if (!credentialStatus.active || !credentialStatus.expiresAt) {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (credentialStatus.expiresAt && current >= credentialStatus.expiresAt) {
        setCredentialStatus({
          active: false,
          createdAt: null,
          expiresAt: null,
          remainingMs: 0,
        });
        setGeneratedToken(null);
      }
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [credentialStatus.active, credentialStatus.expiresAt]);

  const handleToggle = async (collectionName: string, enabled: boolean) => {
    setUpdating((prev) => ({ ...prev, [collectionName]: true }));
    try {
      if (Object.prototype.hasOwnProperty.call(settings, collectionName)) {
        await api.request({
          url: '__migration_sync_settings:update',
          method: 'post',
          params: {
            filter: { collectionName },
          },
          data: { enabled },
        });
      } else {
        await api.request({
          url: '__migration_sync_settings:create',
          method: 'post',
          data: { collectionName, enabled },
        });
      }
      setSettings((prev) => ({ ...prev, [collectionName]: enabled }));
      message.success(t('Setting updated'));
    } catch (err) {
      console.error(err);
      message.error(t('Failed to update setting'));
    } finally {
      setUpdating((prev) => ({ ...prev, [collectionName]: false }));
    }
  };

  const handleBatchToggle = async (enabled: boolean) => {
    if (selectedRowKeys.length === 0) return;

    const updatingUpdates: Record<string, boolean> = {};
    selectedRowKeys.forEach((k) => {
      updatingUpdates[String(k)] = true;
    });
    setUpdating((prev) => ({ ...prev, ...updatingUpdates }));

    try {
      await Promise.all(
        selectedRowKeys.map(async (key) => {
          const collectionName = String(key);
          if (Object.prototype.hasOwnProperty.call(settings, collectionName)) {
            await api.request({
              url: '__migration_sync_settings:update',
              method: 'post',
              params: { filter: { collectionName } },
              data: { enabled },
            });
          } else {
            await api.request({
              url: '__migration_sync_settings:create',
              method: 'post',
              data: { collectionName, enabled },
            });
          }
        }),
      );

      const settingsUpdates: Record<string, boolean> = {};
      selectedRowKeys.forEach((k) => {
        settingsUpdates[String(k)] = enabled;
      });
      setSettings((prev) => ({ ...prev, ...settingsUpdates }));
      message.success(t('Batch updated {{count}} settings', { count: selectedRowKeys.length }));
      setSelectedRowKeys([]);
    } catch (err) {
      console.error(err);
      message.error(t('Failed to update some settings'));
    } finally {
      const updatingUpdatesDone: Record<string, boolean> = {};
      selectedRowKeys.forEach((k) => {
        updatingUpdatesDone[String(k)] = false;
      });
      setUpdating((prev) => ({ ...prev, ...updatingUpdatesDone }));
    }
  };

  const handleSaveConfig = async (key: string, value: string) => {
    try {
      const exists = migrationConfigs.some((c) => c.key === key);
      if (exists) {
        await api.request({
          url: '__migration_sync_config:update',
          method: 'post',
          params: {
            filter: { key },
          },
          data: { value },
        });
        setMigrationConfigs((prev) => prev.map((c) => (c.key === key ? { ...c, value } : c)));
      } else {
        await api.request({
          url: '__migration_sync_config:create',
          method: 'post',
          data: { key, value },
        });
        setMigrationConfigs((prev) => [...prev, { key, value }]);
      }
      message.success(t('Saved {{key}}', { key }));
    } catch (err) {
      console.error(err);
      message.error(t('Failed to save {{key}}', { key }));
    }
  };

  const handleGenerateCredentials = async () => {
    setGeneratingCred(true);
    try {
      const res = await api.request<{ data: GeneratedCredentialResponse }>({
        url: 'sync:generateCredentials',
        method: 'post',
      });
      const data = res.data.data;
      setGeneratedToken(data.token);
      setNowMs(Date.now());
      setCredentialStatus({
        active: true,
        createdAt: data.createdAt,
        expiresAt: data.expiresAt,
        remainingMs: Math.max(0, data.expiresAt - Date.now()),
      });
      message.success(t('Temporary 10-minute credential generated'));
    } catch (err) {
      console.error(err);
      message.error(t('Failed to generate temporary credential'));
    } finally {
      setGeneratingCred(false);
    }
  };

  const handleRevokeCredentials = async () => {
    setRevokingCred(true);
    try {
      await api.request({
        url: 'sync:revokeCredentials',
        method: 'post',
      });
      setGeneratedToken(null);
      setCredentialStatus({
        active: false,
        createdAt: null,
        expiresAt: null,
        remainingMs: 0,
      });
      message.success(t('Temporary credential revoked'));
    } catch (err) {
      console.error(err);
      message.error(t('Failed to revoke temporary credential'));
    } finally {
      setRevokingCred(false);
    }
  };

  const handlePull = async () => {
    const values = form.getFieldsValue();
    const prodUrl = values.prodUrl?.trim();
    const pullKey = values.pullKey?.trim();
    if (!prodUrl || !pullKey) {
      message.warning(t('Production URL and temporary pull credential are required to pull data.'));
      return;
    }

    setPulling(true);
    try {
      await api.request({
        url: 'sync:runPull',
        method: 'post',
        data: {
          prodUrl,
          pullKey,
        },
      });
      message.success(t('Successfully pulled and synced data from production!'));
    } catch (err: unknown) {
      console.error(err);
      const apiErr = err as { response?: { data?: { errors?: { message?: string }[] } }; message?: string };
      message.error(apiErr?.response?.data?.errors?.[0]?.message || apiErr?.message || t('Failed to pull data'));
    } finally {
      setPulling(false);
    }
  };

  if (loading) {
    return <Spin style={{ margin: 24 }} aria-label={t('Loading sync settings')} />;
  }

  const remainingMs =
    credentialStatus.active && credentialStatus.expiresAt ? Math.max(0, credentialStatus.expiresAt - nowMs) : 0;
  const isCredentialActive = credentialStatus.active && remainingMs > 0;

  const tableData: TableCollectionRow[] = allCollections.map((c) => {
    const name = c.name;
    const business = c.isBusiness;
    const defaultOn = !business && !DEFAULT_EXCLUDED_SYSTEM_COLLECTIONS.has(name);
    const enabled = Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : defaultOn;

    return {
      key: name,
      name,
      title: c.title || c.name,
      isBusiness: business,
      enabled,
    };
  });

  const columns: ColumnsType<TableCollectionRow> = [
    {
      title: t('Collection Name'),
      dataIndex: 'name',
      key: 'name',
    },
    {
      title: t('Title'),
      dataIndex: 'title',
      key: 'title',
    },
    {
      title: t('Sync Export Enabled'),
      key: 'action',
      render: (_value, record) => (
        <Switch
          checked={record.enabled}
          loading={updating[record.name]}
          aria-label={t('Toggle export for {{name}}', { name: record.name })}
          onChange={(checked) => handleToggle(record.name, checked)}
        />
      ),
    },
  ];

  return (
    <div style={{ padding: 24, background: '#f0f2f5', minHeight: '100vh' }}>
      <Space direction="vertical" style={{ width: '100%' }} size="large">
        <Card title={t('Database Pull Operation (Dev Side)')}>
          <Form form={form} layout="vertical">
            <Form.Item label={t('Production URL (Dev Side)')} name="prodUrl">
              <Input
                placeholder="https://prod.example.com"
                onBlur={(e) => handleSaveConfig('prodUrl', e.target.value)}
              />
            </Form.Item>
            <Form.Item
              label={t('Temporary Pull Credential (Generated on Prod)')}
              name="pullKey"
              extra={t('Paste the 10-minute credential generated on Production. After syncing, your Dev root user password will also be set to this credential.')}
            >
              <Input.Password placeholder={t('Paste 10-minute temporary credential')} autoComplete="off" />
            </Form.Item>
            <Button type="primary" onClick={handlePull} loading={pulling}>
              {t('Pull from Prod')}
            </Button>
          </Form>
        </Card>

        <Card title={t('Temporary Pull Credentials (Production Side)')}>
          <Space direction="vertical" style={{ width: '100%' }} size="middle">
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              {t(
                'Generate a temporary credential valid for 10 minutes. Dev must provide this matching credential to pull data from this server. It can be reused within the 10-minute window until it expires or is revoked.',
              )}
            </Typography.Paragraph>

            <Space wrap align="center">
              {isCredentialActive && credentialStatus.expiresAt ? (
                <>
                  <Tag color="green">{t('Active')}</Tag>
                  <Typography.Text aria-live="polite">
                    {t('Expires in {{countdown}} (at {{time}})', {
                      countdown: formatCountdown(remainingMs),
                      time: new Date(credentialStatus.expiresAt).toLocaleTimeString(),
                    })}
                  </Typography.Text>
                </>
              ) : (
                <Tag>{t('No active credential')}</Tag>
              )}
            </Space>

            {generatedToken && isCredentialActive && (
              <Alert
                type="success"
                showIcon
                message={t('Copy this temporary credential now — for security, it cannot be viewed again after leaving this page.')}
                description={
                  <Typography.Text code copyable={{ text: generatedToken }}>
                    {generatedToken}
                  </Typography.Text>
                }
              />
            )}

            <Space wrap>
              <Button type="primary" onClick={handleGenerateCredentials} loading={generatingCred}>
                {isCredentialActive ? t('Regenerate 10-Min Credential') : t('Generate 10-Min Credential')}
              </Button>
              {isCredentialActive && (
                <Button danger onClick={handleRevokeCredentials} loading={revokingCred}>
                  {t('Revoke Credential')}
                </Button>
              )}
            </Space>
          </Space>
        </Card>

        <Card title={t('Production Export Settings')}>
          <Typography.Paragraph>
            {t(
              'Configure which tables are exported when this server acts as Production and the /api/sync:pull endpoint is called. Business collections are not exported with real rows unless explicitly enabled.',
            )}
          </Typography.Paragraph>
          <Space style={{ marginBottom: 16 }}>
            <Switch
              checked={isBusiness}
              aria-label={t('Switch between system and business collections')}
              onChange={(checked) => {
                setIsBusiness(checked);
                setSelectedRowKeys([]);
              }}
              checkedChildren={t('Business Collections')}
              unCheckedChildren={t('System Collections')}
            />
            {selectedRowKeys.length > 0 && (
              <>
                <Button onClick={() => handleBatchToggle(true)}>
                  {t('Enable Selected ({{count}})', { count: selectedRowKeys.length })}
                </Button>
                <Button onClick={() => handleBatchToggle(false)} danger>
                  {t('Disable Selected ({{count}})', { count: selectedRowKeys.length })}
                </Button>
              </>
            )}
          </Space>
          <Table
            rowSelection={{
              selectedRowKeys,
              onChange: setSelectedRowKeys,
            }}
            dataSource={tableData.filter((i) => i.isBusiness === isBusiness)}
            columns={columns}
            size="small"
            pagination={false}
          />
        </Card>
      </Space>
    </div>
  );
};
