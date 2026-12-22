import { TOKEN_STATUS_ENUM } from '@queueos/contracts';
import { cn } from '@queueos/ui';

export function App() {
  return (
    <main className={cn('min-h-screen bg-slate-50 p-8 text-slate-900')}>
      <h1 className="text-2xl font-semibold">QueueOS</h1>
      <p className="mt-2 text-sm text-slate-600">
        Foundation scaffold ready ({TOKEN_STATUS_ENUM.length} token states configured).
      </p>
    </main>
  );
}
