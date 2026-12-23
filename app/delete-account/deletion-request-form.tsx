'use client';

import { useActionState } from 'react';
import { submitDeletionRequest, type DeletionRequestState } from './actions';

const initial: DeletionRequestState = { status: 'idle' };

export function DeletionRequestForm() {
  const [state, action, pending] = useActionState(submitDeletionRequest, initial);
  return (
    <form action={action} className="mt-5 space-y-4">
      <div>
        <label htmlFor="deletion-email" className="mb-1 block text-sm font-bold">
          بريد الحساب الإلكتروني
        </label>
        <input
          id="deletion-email"
          name="email"
          type="email"
          required
          autoComplete="email"
          className="min-h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50"
        />
      </div>
      <div>
        <label htmlFor="deletion-reason" className="mb-1 block text-sm font-bold">
          سبب الحذف (اختياري)
        </label>
        <textarea
          id="deletion-reason"
          name="reason"
          maxLength={500}
          rows={3}
          className="w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50"
        />
      </div>
      <input type="text" name="website" tabIndex={-1} autoComplete="off" className="hidden" aria-hidden="true" />
      {state.message && (
        <p role={state.status === 'error' ? 'alert' : 'status'} className="text-sm font-semibold leading-7">
          {state.message}
        </p>
      )}
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-xl bg-red-700 px-6 py-3 font-extrabold text-white hover:bg-red-800 disabled:opacity-60"
      >
        {pending ? 'جارٍ الإرسال…' : 'اطلب حذف الحساب'}
      </button>
    </form>
  );
}
