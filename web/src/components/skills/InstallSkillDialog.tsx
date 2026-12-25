import { useState } from 'react';
import { Loader2, GitBranch, FileArchive, Package } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface InstallSkillDialogProps {
  open: boolean;
  onClose: () => void;
  onInstall: (pkg: string) => Promise<void>;
  onImportGit: (options: {
    url: string;
    ref?: string;
    subdirectory?: string;
    replace?: boolean;
  }) => Promise<string[]>;
  onImportArchive: (file: File, replace?: boolean) => Promise<string[]>;
  installing: boolean;
}

type Tab = 'manual' | 'git' | 'zip';

export function InstallSkillDialog({
  open,
  onClose,
  onInstall,
  onImportGit,
  onImportArchive,
  installing,
}: InstallSkillDialogProps) {
  const [tab, setTab] = useState<Tab>('manual');
  const [pkg, setPkg] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('');
  const [gitSubdirectory, setGitSubdirectory] = useState('');
  const [archive, setArchive] = useState<File | null>(null);
  const [replaceExisting, setReplaceExisting] = useState(false);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pkg.trim();
    if (!trimmed) {
      toast.error('请输入技能包名称');
      return;
    }

    try {
      await onInstall(trimmed);
      setPkg('');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '安装失败');
    }
  };

  const handleGitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gitUrl.trim()) return;
    try {
      const installed = await onImportGit({
        url: gitUrl.trim(),
        ref: gitRef.trim() || undefined,
        subdirectory: gitSubdirectory.trim() || undefined,
        replace: replaceExisting,
      });
      toast.success(`已导入 ${installed.length} 个技能`);
      handleClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Git 导入失败');
    }
  };

  const handleArchiveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archive) return;
    try {
      const installed = await onImportArchive(archive, replaceExisting);
      toast.success(`已导入 ${installed.length} 个技能`);
      handleClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'ZIP 导入失败');
    }
  };

  const handleClose = () => {
    if (!installing) {
      setPkg('');
      setGitUrl('');
      setGitRef('');
      setGitSubdirectory('');
      setArchive(null);
      setReplaceExisting(false);
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && handleClose()}>
      <DialogContent className="sm:max-w-lg max-h-[80vh] flex flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>安装技能</DialogTitle>
        </DialogHeader>

        {/* Tabs */}
        <div
          className="flex overflow-x-auto border-b border-border shrink-0"
          role="tablist"
          aria-label="技能导入方式"
        >
          <button
            type="button"
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              tab === 'manual'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
            onClick={() => {
              setTab('manual');
            }}
            disabled={installing}
            role="tab"
            aria-selected={tab === 'manual'}
          >
            <Package className="size-3.5 inline-block mr-1.5 -mt-0.5" />
            手动安装
          </button>
          <button
            type="button"
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              tab === 'git'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
            onClick={() => {
              setTab('git');
            }}
            disabled={installing}
            role="tab"
            aria-selected={tab === 'git'}
          >
            <GitBranch className="size-3.5 inline-block mr-1.5 -mt-0.5" />
            Git
          </button>
          <button
            type="button"
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              tab === 'zip'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
            onClick={() => {
              setTab('zip');
            }}
            disabled={installing}
            role="tab"
            aria-selected={tab === 'zip'}
          >
            <FileArchive className="size-3.5 inline-block mr-1.5 -mt-0.5" />
            ZIP
          </button>
        </div>

        {/* Manual Tab */}
        {tab === 'manual' && (
          <form onSubmit={handleManualSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="skill-pkg"
                className="block text-sm font-medium text-foreground mb-2"
              >
                技能包名称
              </label>
              <Input
                id="skill-pkg"
                type="text"
                value={pkg}
                onChange={(e) => setPkg(e.target.value)}
                placeholder="owner/repo、owner/repo@skill 或 GitHub URL"
                disabled={installing}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                支持格式：owner/repo、owner/repo@skill 或 GitHub URL
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <Button
                type="button"
                variant="ghost"
                onClick={handleClose}
                disabled={installing}
              >
                取消
              </Button>
              <Button type="submit" disabled={installing || !pkg.trim()}>
                {installing && <Loader2 className="size-4 animate-spin" />}
                安装
              </Button>
            </div>
          </form>
        )}

        {tab === 'git' && (
          <form onSubmit={handleGitSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="skill-git-url"
                className="block text-sm font-medium text-foreground mb-2"
              >
                HTTPS Git 仓库地址
              </label>
              <Input
                id="skill-git-url"
                type="url"
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/owner/repo.git"
                disabled={installing}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="skill-git-ref"
                  className="block text-xs font-medium text-muted-foreground mb-1.5"
                >
                  分支或 Tag（可选）
                </label>
                <Input
                  id="skill-git-ref"
                  value={gitRef}
                  onChange={(e) => setGitRef(e.target.value)}
                  placeholder="main"
                  disabled={installing}
                />
              </div>
              <div>
                <label
                  htmlFor="skill-git-subdirectory"
                  className="block text-xs font-medium text-muted-foreground mb-1.5"
                >
                  子目录（可选）
                </label>
                <Input
                  id="skill-git-subdirectory"
                  value={gitSubdirectory}
                  onChange={(e) => setGitSubdirectory(e.target.value)}
                  placeholder="skills/review"
                  disabled={installing}
                />
              </div>
            </div>
            <ReplaceExistingCheckbox
              checked={replaceExisting}
              onChange={setReplaceExisting}
              disabled={installing}
            />
            <DialogActions
              onCancel={handleClose}
              disabled={!gitUrl.trim() || installing}
              loading={installing}
              submitLabel="从 Git 导入"
            />
          </form>
        )}

        {tab === 'zip' && (
          <form onSubmit={handleArchiveSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="skill-archive"
                className="block text-sm font-medium text-foreground mb-2"
              >
                技能 ZIP 文件
              </label>
              <Input
                id="skill-archive"
                type="file"
                accept=".zip,application/zip"
                onChange={(e) => setArchive(e.target.files?.[0] ?? null)}
                disabled={installing}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                最大 10 MB，可包含一个或多个带 SKILL.md 的技能目录。
              </p>
            </div>
            <ReplaceExistingCheckbox
              checked={replaceExisting}
              onChange={setReplaceExisting}
              disabled={installing}
            />
            <DialogActions
              onCancel={handleClose}
              disabled={installing || !archive}
              loading={installing}
              submitLabel="导入 ZIP"
            />
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReplaceExistingCheckbox({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className="flex items-start gap-2 text-xs text-muted-foreground">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        disabled={disabled}
        className="mt-0.5 size-4 accent-primary"
      />
      <span>覆盖同名用户级技能（默认遇到冲突时停止，不修改现有技能）</span>
    </label>
  );
}

function DialogActions({
  onCancel,
  disabled,
  loading,
  submitLabel,
}: {
  onCancel: () => void;
  disabled: boolean;
  loading: boolean;
  submitLabel: string;
}) {
  return (
    <div className="flex items-center justify-end gap-3 pt-2">
      <Button
        type="button"
        variant="ghost"
        onClick={onCancel}
        disabled={disabled}
      >
        取消
      </Button>
      <Button type="submit" disabled={disabled}>
        {loading && <Loader2 className="size-4 animate-spin" />}
        {submitLabel}
      </Button>
    </div>
  );
}
