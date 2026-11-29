import { useEffect, useState } from "react";

function HealthBadge() {
  const [health, setHealth] = useState(null);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ status: "error", ai: "?", speech: "?" }));
  }, []);

  if (!health) return null;

  const aiColor = health.ai === "ready" ? "bg-green-100 text-green-800" : "bg-yellow-100 text-yellow-800";
  const speechColor = health.speech === "sarvam" ? "bg-blue-100 text-blue-800" : "bg-gray-100 text-gray-700";

  return (
    <div className="flex gap-2 justify-center flex-wrap mt-3">
      <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${aiColor}`}>
        AI: {health.ai}
      </span>
      <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${speechColor}`}>
        Speech: {health.speech}
      </span>
    </div>
  );
}

export default function Home() {
  return (
    <div className="min-h-screen bg-gradient-to-br from-orange-50 to-amber-100 flex flex-col items-center justify-center p-6">
      <div className="bg-white rounded-2xl shadow-lg p-10 max-w-sm w-full text-center">
        <div className="text-5xl mb-3">🛒</div>
        <h1 className="text-3xl font-bold text-gray-900 mb-0.5">Kural Angadi</h1>
        <p
          className="text-xs font-medium text-gray-600 mb-1"
          style={{ fontFamily: '"Noto Sans Tamil", sans-serif' }}
        >
          குரல் அங்காடி
        </p>
        <p className="text-sm text-gray-500 mb-8">Voice-first grocery billing</p>

        <div className="flex flex-col gap-4">
          <a
            href="/customer"
            className="block w-full py-3 px-6 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-semibold text-lg transition-colors"
          >
            🎙️ Customer
          </a>
          <a
            href="/shopkeeper"
            className="block w-full py-3 px-6 rounded-xl bg-amber-700 hover:bg-amber-800 text-white font-semibold text-lg transition-colors"
          >
            🏪 Shopkeeper
          </a>
        </div>

        <HealthBadge />
      </div>
    </div>
  );
}
