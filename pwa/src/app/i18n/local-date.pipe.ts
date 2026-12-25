import { inject, Pipe, type PipeTransform } from '@angular/core';
import { Localization } from './localization';

export type LocalDateFormat = 'date' | 'yearMonth' | 'monthDay' | 'time' | 'short' | 'dateTime' | 'monthDayTime';

const options: Record<LocalDateFormat, Intl.DateTimeFormatOptions> = {
  yearMonth: { year: 'numeric', month: 'short' },
  monthDay: { month: 'short', day: 'numeric' },
  date: { year: 'numeric', month: 'short', day: 'numeric' },
  time: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  short: { dateStyle: 'short' },
  dateTime: { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  monthDayTime: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
};

const formatters = new Map<string, Intl.DateTimeFormat>();

export function formatLocalDate(date: Date, locale: string, format: LocalDateFormat): string {
  const key = `${locale}:${format}`;
  let value = formatters.get(key);
  if (!value) {
    value = new Intl.DateTimeFormat(locale, options[format]);
    formatters.set(key, value);
  }
  return value.format(date);
}

@Pipe({ name: 'localDate', pure: false })
export class LocalDatePipe implements PipeTransform {
  private readonly localization = inject(Localization);

  transform(value: string | Date | number | null | undefined, format: LocalDateFormat = 'date'): string {
    if (value == null || value === '') return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return formatLocalDate(date, this.localization.locale(), format);
  }
}
