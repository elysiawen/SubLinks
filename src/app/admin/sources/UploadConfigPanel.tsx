'use client';

import { useState, useRef } from 'react';
import { useToast } from '@/components/ToastProvider';
import { useTranslations } from 'next-intl';
import { useErrors } from '@/lib/use-errors';
import { previewParseStats, uploadUpstreamSourceConfig } from './actions';

interface UploadConfigPanelProps {
    sourceName: string;
    onSuccess: () => void;
    onCancel: () => void;
}

const MAX_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Inline panel (no modal shell) for updating an upstream source by uploading
 * or pasting a config file. Rendered inside the refresh dialog's "manual" tab.
 */
export default function UploadConfigPanel({ sourceName, onSuccess, onCancel }: UploadConfigPanelProps) {
    const t = useTranslations('admin.sourceUpload');
    const { success, error } = useToast();
    const tError = useErrors();

    const [inputTab, setInputTab] = useState<'file' | 'paste'>('file');
    const [fileName, setFileName] = useState('');
    const [content, setContent] = useState('');
    const [mode, setMode] = useState<'replace' | 'append'>('replace');
    const [preview, setPreview] = useState<{ proxies: number; groups: number; rules: number } | null>(null);
    const [parsing, setParsing] = useState(false);
    const [saving, setSaving] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const handleFileChange = async (file?: File) => {
        if (!file) return;
        if (file.size > MAX_FILE_SIZE) {
            error(t('fileTooLarge'));
            return;
        }
        try {
            const text = await file.text();
            setContent(text);
            setFileName(file.name);
            setPreview(null);
        } catch (e) {
            error(t('readFileFailed', { error: String(e) }));
        }
    };

    const handlePreview = async () => {
        const raw = content.trim();
        if (!raw) {
            error(t('enterContentFirst'));
            return;
        }
        setParsing(true);
        try {
            const counts = await previewParseStats(raw);
            if (counts.proxies === 0 && counts.groups === 0 && counts.rules === 0) {
                setPreview(null);
                error(tError('parseNoData'));
            } else {
                setPreview(counts);
            }
        } catch (e) {
            error(t('parseFailed', { error: String(e) }));
        }
        setParsing(false);
    };

    const handleSubmit = async () => {
        const raw = content.trim();
        if (!raw) {
            error(t('enterContentFirst'));
            return;
        }
        setSaving(true);
        try {
            const res = await uploadUpstreamSourceConfig(sourceName, raw, mode);
            if ('error' in res) {
                error(tError(res.error));
                setSaving(false);
                return;
            }
            success(t('success', {
                proxies: res.stats.proxies,
                groups: res.stats.groups,
                rules: res.stats.rules,
            }));
            setSaving(false);
            onSuccess();
        } catch (e) {
            error(t('uploadFailed', { error: String(e) }));
            setSaving(false);
        }
    };

    return (
        <div className="space-y-4">
            <p className="text-sm text-text-tertiary">{t('description')}</p>

            {/* Input method switcher: upload file vs paste content */}
            <div className="flex justify-center">
                <div className="relative flex p-1 bg-muted rounded-xl w-full max-w-xs">
                    <div
                        className="absolute bg-card rounded-lg shadow-sm transition-all duration-300 ease-out"
                        style={{
                            left: inputTab === 'file' ? '4px' : '50%',
                            width: 'calc(50% - 4px)',
                            height: 'calc(100% - 8px)',
                            top: '4px',
                        }}
                    />
                    <button
                        type="button"
                        onClick={() => setInputTab('file')}
                        className={`relative flex-1 py-1.5 text-sm font-semibold transition-colors duration-200 ${inputTab === 'file' ? 'text-accent-foreground' : 'text-text-tertiary hover:text-text-secondary'}`}
                    >
                        📄 {t('tabFile')}
                    </button>
                    <button
                        type="button"
                        onClick={() => setInputTab('paste')}
                        className={`relative flex-1 py-1.5 text-sm font-semibold transition-colors duration-200 ${inputTab === 'paste' ? 'text-accent-foreground' : 'text-text-tertiary hover:text-text-secondary'}`}
                    >
                        📝 {t('tabPaste')}
                    </button>
                </div>
            </div>

            <input
                ref={fileInputRef}
                type="file"
                accept=".yaml,.yml,.txt,.conf,.json,text/plain"
                className="hidden"
                onChange={e => handleFileChange(e.target.files?.[0])}
            />

            {inputTab === 'file' ? (
                <div>
                    <label className="block text-sm font-semibold text-text-secondary mb-2">{t('fileLabel')}</label>
                    <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="w-full border-2 border-dashed border-border-strong rounded-xl px-4 py-5 text-center hover:border-blue-400 hover:bg-accent transition-colors"
                    >
                        <div className="text-2xl mb-1">📄</div>
                        <div className="text-sm font-medium text-text-secondary break-all">
                            {fileName || t('selectFile')}
                        </div>
                        <div className="text-xs text-text-quaternary mt-1">{t('fileHint')}</div>
                    </button>
                </div>
            ) : (
                <textarea
                    value={content}
                    onChange={e => { setContent(e.target.value); setPreview(null); }}
                    rows={7}
                    placeholder={t('pastePlaceholder')}
                    className="w-full border border-border-strong rounded-lg px-3 py-2.5 text-sm font-mono resize-y outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-400 bg-muted transition"
                />
            )}

            <div className="flex items-center gap-3 flex-wrap">
                <button
                    onClick={handlePreview}
                    disabled={parsing || !content.trim()}
                    className="px-4 py-2 text-sm font-medium rounded-lg bg-accent text-accent-foreground hover:bg-blue-100 dark:hover:bg-blue-500/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-2"
                >
                    {parsing && <div className="w-3.5 h-3.5 border-2 border-blue-300 border-t-blue-600 rounded-full animate-spin" />}
                    {parsing ? t('parsing') : t('preview')}
                </button>
                {preview && (
                    <span className="text-sm text-green-600 dark:text-green-400 font-medium">
                        {t('previewResult', {
                            proxies: preview.proxies,
                            groups: preview.groups,
                            rules: preview.rules,
                        })}
                    </span>
                )}
            </div>

            {/* Update mode */}
            <div>
                <label className="block text-sm font-semibold text-text-secondary mb-2">{t('modeLabel')}</label>
                <div className="flex gap-2">
                    {(['replace', 'append'] as const).map(m => (
                        <button
                            key={m}
                            type="button"
                            onClick={() => setMode(m)}
                            className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${mode === m
                                ? 'border-blue-400 bg-accent text-accent-foreground'
                                : 'border-border-strong text-text-tertiary hover:bg-muted'
                                }`}
                        >
                            {m === 'replace' ? t('modeReplace') : t('modeAppend')}
                        </button>
                    ))}
                </div>
                <p className="text-xs text-text-tertiary mt-2">
                    {mode === 'replace' ? t('replaceHint') : t('appendHint')}
                </p>
            </div>

            <div className="bg-yellow-50 dark:bg-yellow-500/10 border border-yellow-200 dark:border-yellow-800 rounded-lg p-3">
                <p className="text-xs text-yellow-800 dark:text-yellow-300">⚠️ {t('warning')}</p>
            </div>

            <div className="flex gap-2 pt-2">
                <button
                    onClick={handleSubmit}
                    disabled={saving || !content.trim()}
                    className="flex-1 px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors font-medium flex items-center justify-center gap-2"
                >
                    {saving && <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
                    {saving ? t('uploading') : t('confirm')}
                </button>
                <button
                    onClick={onCancel}
                    className="px-4 py-2 border border-border-input text-text-secondary rounded-lg hover:bg-muted transition-colors font-medium"
                >
                    {t('cancel')}
                </button>
            </div>
        </div>
    );
}
