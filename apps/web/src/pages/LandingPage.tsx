import { Link } from 'react-router-dom';
import { Activity, ArrowRight, Cpu, Layers, Lock, RefreshCw, Zap } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';

const FEATURES = [
  {
    icon: Layers,
    title: 'Priority Service Bus Routing',
    description:
      'SQL-filtered HIGH, NORMAL, and LOW subscriptions with isolated worker scaling and starvation prevention.',
  },
  {
    icon: RefreshCw,
    title: 'Transactional Outbox & Fencing',
    description:
      'Atomic Cosmos DB Job + Outbox batches paired with monotonic leaseEpoch fencing against zombie workers.',
  },
  {
    icon: Cpu,
    title: '5 Extensible Processors',
    description:
      'PDF watermarking/metadata, Sharp image compression, CSV analytics, bulk email simulation, and file transforms.',
  },
  {
    icon: Lock,
    title: 'Zero-Trust SAS & RBAC',
    description:
      'Short-lived JWTs, rotating HttpOnly refresh cookies with reuse detection, and time-limited Blob SAS downloads.',
  },
];

export function LandingPage() {
  const { user } = useAuth();

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="border-b border-slate-800/80 px-6 py-4 flex items-center justify-between max-w-7xl w-full mx-auto">
        <div className="flex items-center gap-2.5">
          <Activity className="h-6 w-6 text-sky-400" />
          <span className="text-lg font-bold tracking-tight text-white">AzureFlow</span>
        </div>
        <div className="flex items-center gap-3">
          {user ? (
            <Link
              to="/dashboard"
              className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400"
            >
              Open Dashboard
              <ArrowRight className="h-4 w-4" />
            </Link>
          ) : (
            <>
              <Link
                to="/login"
                className="rounded-lg px-4 py-2 text-sm font-medium text-slate-300 hover:text-white"
              >
                Sign in
              </Link>
              <Link
                to="/register"
                className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400"
              >
                Get Started
                <ArrowRight className="h-4 w-4" />
              </Link>
            </>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-16 lg:py-24">
        <div className="max-w-3xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-xs font-medium text-sky-300 mb-6">
            <Zap className="h-3.5 w-3.5" />
            Cloud-Native Distributed Job Processing Platform
          </div>
          <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-white leading-tight">
            Asynchronous workloads,{' '}
            <span className="text-sky-400">engineered for fault tolerance.</span>
          </h1>
          <p className="mt-5 text-base sm:text-lg text-slate-400 leading-relaxed">
            Submit compute-intensive PDF, image, CSV, email, and transformation tasks through a
            non-blocking REST API backed by Azure Cosmos DB Transactional Outbox, Azure Service Bus
            priority queues, and horizontally scaled background workers.
          </p>
          <div className="mt-8 flex flex-wrap gap-4">
            <Link
              to={user ? '/jobs/new' : '/register'}
              className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-5 py-3 text-sm font-semibold text-slate-950 hover:bg-sky-400"
            >
              {user ? 'Submit a Job' : 'Create Free Account'}
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              to="/login"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-5 py-3 text-sm font-semibold text-slate-200 hover:bg-slate-900"
            >
              Sign in to Console
            </Link>
          </div>
        </div>

        <div className="mt-16 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map((f) => {
            const Icon = f.icon;
            return (
              <div
                key={f.title}
                className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 hover:border-slate-700 transition-colors"
              >
                <Icon className="h-6 w-6 text-sky-400 mb-4" />
                <h2 className="text-sm font-semibold text-white">{f.title}</h2>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">{f.description}</p>
              </div>
            );
          })}
        </div>
      </main>
    </div>
  );
}
