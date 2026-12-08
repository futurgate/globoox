'use client';

import { useEffect, useState } from 'react';
import { ApiRequestError, getJobStatus } from '@/lib/api';

type Props = {
  bookId: string;
  status: string | null;
  processingError?: string | null;
  processingProgress?: number | null;
};

function importStage(progress: number): string {
  if (progress < 5) return 'Ожидает обработчика';
  if (progress < 15) return 'Загружаем файл';
  if (progress < 30) return 'Разбираем EPUB';
  if (progress < 45) return 'Сохраняем главы';
  if (progress < 90) return 'Сохраняем текст книги';
  if (progress < 98) return 'Завершаем импорт';
  return 'Подготавливаем книгу';
}

export default function BookImportStatus({ bookId, status, processingError, processingProgress }: Props) {
  const [jobError, setJobError] = useState('');

  useEffect(() => {
    if (status !== 'error' || processingError) return;
    const controller = new AbortController();
    void getJobStatus(bookId, controller.signal).then(job => {
      if (!controller.signal.aborted) setJobError(job.failReason || 'Задание завершилось, подробности ошибки недоступны.');
    }).catch(error => {
      if (controller.signal.aborted) return;
      setJobError(error instanceof ApiRequestError && error.status === 404
        ? 'Задание уже удалено из очереди. Повторите загрузку книги.'
        : 'Не удалось получить причину ошибки. Обновите страницу и попробуйте снова.');
    });
    return () => controller.abort();
  }, [bookId, processingError, status]);

  if (status === 'ready') return null;
  if (status === 'error') return <small role="alert" className="mt-1 block break-words text-[var(--app-text-muted)]">
    Ошибка импорта: {processingError || jobError || 'Загружаем подробности ошибки…'}
  </small>;

  const progress = typeof processingProgress === 'number'
    ? Math.max(0, Math.min(100, Math.round(processingProgress)))
    : null;
  const label = progress == null
    ? status === 'pending' ? 'В очереди на импорт' : 'Идёт импорт'
    : `${importStage(progress)} · ${progress}%`;
  return <small className="mt-1 block break-words text-[var(--app-text-muted)]" role="status" aria-live="polite">{label}</small>;
}
