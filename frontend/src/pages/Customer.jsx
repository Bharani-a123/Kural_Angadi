import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

const SpeechRecognition =
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null;

// ── Tiny CSS animation (injected once) ───────────────────────────────────────
const STYLE_ID = "voicefirst-anims";
if (typeof document !== "undefined" && !document.getElementById(STYLE_ID)) {
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
    @keyframes vf-row-in {
      from { opacity:0; transform:translateY(-8px); }
      to   { opacity:1; transform:translateY(0); }
    }
    .vf-row-in { animation: vf-row-in .35s ease-out; }
    @keyframes vf-pulse-total {
      0%,100% { transform:scale(1); }
      50%     { transform:scale(1.08); }
    }
    .vf-pulse-total { animation: vf-pulse-total .4s ease-in-out; }
  `;
  document.head.appendChild(s);
}

export default function Customer() {
  const [health, setHealth] = useState(null);
  const [isListening, setIsListening] = useState(false);
  const [finalTranscript, setFinalTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [speechError, setSpeechError] = useState("");
  const [typedOrder, setTypedOrder] = useState("");

  // Bill state from agent
  const [bill, setBill] = useState({ items: [], questions: [], unknown: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [agentError, setAgentError] = useState("");
  const [totalKey, setTotalKey] = useState(0); // triggers pulse animation

  // Order confirmation state
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState("");
  const [confirmedOrder, setConfirmedOrder] = useState(null);

  const recognitionRef = useRef(null);
  const pendingTranscriptRef = useRef(""); // accumulates text to send

  // MediaRecorder refs (for Sarvam mode)
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const streamRef = useRef(null);

  // Determine speech mode from health
  const useSarvam = health?.speech === "sarvam";
  const hasBrowserSpeech = !!SpeechRecognition;
  // Sarvam mode uses MediaRecorder; browser mode uses Web Speech API
  const canSpeak = useSarvam || hasBrowserSpeech;

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ status: "error", ai: "key not set", speech: "browser" }));
  }, []);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch { /* cleanup */ }
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try { mediaRecorderRef.current.stop(); } catch { /* cleanup */ }
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  // ── Send transcript to agent ───────────────────────────────────────────────
  const sendToAgent = useCallback(
    async (transcript) => {
      const text = transcript.trim();
      if (!text) return;

      setLoading(true);
      setAgentError("");

      try {
        const resp = await fetch("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transcript: text, bill }),
        });

        if (resp.status === 429) {
          const data = await resp.json().catch(() => ({}));
          setAgentError(data.error || "Too many requests. Please wait a moment.");
          return;
        }
        if (resp.status === 503) {
          const data = await resp.json();
          setAgentError(data.error || "AI key not set");
          return;
        }
        if (resp.status === 504) {
          setAgentError("AI agent timed out. Try a shorter request.");
          return;
        }
        if (!resp.ok) {
          setAgentError(`Agent error (${resp.status})`);
          return;
        }

        const updated = await resp.json();
        const prevTotal = bill.total;
        setBill(updated);
        if (updated.total !== prevTotal) {
          setTotalKey((k) => k + 1);
        }
      } catch (err) {
        setAgentError("Could not reach the server.");
      } finally {
        setLoading(false);
      }
    },
    [bill],
  );

  // ── Send audio to Sarvam /api/speech, then feed transcript to agent ────────
  const sendAudioToSarvam = useCallback(
    async (audioBlob) => {
      if (!audioBlob || audioBlob.size === 0) return;

      setLoading(true);
      setAgentError("");
      setSpeechError("");

      try {
        const formData = new FormData();
        formData.append("file", audioBlob, "audio.webm");

        const resp = await fetch("/api/speech", {
          method: "POST",
          body: formData,
        });

        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          setSpeechError(data.error || `Speech API error (${resp.status})`);
          setLoading(false);
          return;
        }

        const data = await resp.json();
        const transcript = data.transcript || "";

        if (!transcript.trim()) {
          setSpeechError("No speech detected. Please try again.");
          setLoading(false);
          return;
        }

        setFinalTranscript((prev) => (prev ? `${prev}, ${transcript}` : transcript));
        // Now send the transcript to the billing agent
        // setLoading is still true — sendToAgent will clear it
        await sendToAgent(transcript);
      } catch (err) {
        setSpeechError("Could not reach the speech server.");
        setLoading(false);
      }
    },
    [sendToAgent],
  );

  // ── Sarvam: MediaRecorder start/stop ───────────────────────────────────────
  const startSarvamRecording = async () => {
    setSpeechError("");
    setAgentError("");
    audioChunksRef.current = [];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      // Prefer webm/opus; fall back to whatever the browser supports
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "";

      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.onstop = () => {
        // Release mic
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;

        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || "audio/webm" });
        audioChunksRef.current = [];
        sendAudioToSarvam(blob);
      };

      recorder.onerror = () => {
        setSpeechError("Recording error. Please try again.");
        setIsListening(false);
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      };

      recorder.start();
      setIsListening(true);
    } catch (err) {
      if (err.name === "NotAllowedError") {
        setSpeechError("Microphone permission denied. Please allow mic access or type below.");
      } else {
        setSpeechError("Could not access microphone. Please try again or type below.");
      }
    }
  };

  const stopSarvamRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
    setIsListening(false);
  };

  // ── Browser Web Speech API start/stop ──────────────────────────────────────
  const startBrowserSpeech = () => {
    if (!SpeechRecognition) return;

    setSpeechError("");
    setAgentError("");
    pendingTranscriptRef.current = "";

    const recognition = new SpeechRecognition();
    recognition.lang = "en-IN";
    recognition.interimResults = true;
    recognition.continuous = true;

    recognition.onresult = (event) => {
      let finalChunk = "";
      let interimChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const text = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalChunk += text + " ";
        } else {
          interimChunk += text;
        }
      }
      if (finalChunk) {
        setFinalTranscript((prev) => (prev + " " + finalChunk).trim());
        pendingTranscriptRef.current = (pendingTranscriptRef.current + " " + finalChunk).trim();
      }
      setInterimTranscript(interimChunk);
    };

    recognition.onerror = (event) => {
      if (event.error === "not-allowed") {
        setSpeechError("Microphone permission denied. Please allow mic access or type below.");
      } else if (event.error !== "aborted" && event.error !== "no-speech") {
        setSpeechError(`Speech error: ${event.error}. You can type your order below.`);
      }
      setIsListening(false);
    };

    recognition.onend = () => {
      setIsListening(false);
      setInterimTranscript("");
      // Auto-send accumulated transcript when user stops speaking
      if (pendingTranscriptRef.current.trim()) {
        sendToAgent(pendingTranscriptRef.current);
        pendingTranscriptRef.current = "";
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
    setIsListening(true);
  };

  const stopBrowserSpeech = () => {
    recognitionRef.current?.stop();
    setIsListening(false);
  };

  // ── Unified toggle ────────────────────────────────────────────────────────
  const toggleListening = () => {
    if (isListening) {
      if (useSarvam) {
        stopSarvamRecording();
      } else {
        stopBrowserSpeech();
      }
      return;
    }

    if (useSarvam) {
      startSarvamRecording();
    } else {
      startBrowserSpeech();
    }
  };

  // ── Text submit ────────────────────────────────────────────────────────────
  const handleTextSubmit = (e) => {
    e.preventDefault();
    const trimmed = typedOrder.trim();
    if (!trimmed || loading) return;
    setFinalTranscript((prev) => (prev ? `${prev}, ${trimmed}` : trimmed));
    setTypedOrder("");
    sendToAgent(trimmed);
  };

  // ── Tap corrections ────────────────────────────────────────────────────────
  const adjustQty = (productId, delta) => {
    const item = bill.items.find((i) => i.product_id === productId);
    if (!item) return;
    const newQty = Math.round((item.qty + delta) * 100) / 100;
    if (newQty <= 0) {
      removeItem(productId);
      return;
    }
    if (newQty > 50) return;
    const updated = {
      ...bill,
      items: bill.items.map((i) =>
        i.product_id === productId
          ? { ...i, qty: newQty, line_total: Math.round(newQty * i.unit_price * 100) / 100 }
          : i,
      ),
    };
    updated.total = Math.round(updated.items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
    setBill(updated);
    setTotalKey((k) => k + 1);
  };

  const removeItem = (productId) => {
    const items = bill.items.filter((i) => i.product_id !== productId);
    const total = Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
    setBill({ ...bill, items, total });
    setTotalKey((k) => k + 1);
  };

  const removeUnknown = (idx) => {
    setBill({ ...bill, unknown: bill.unknown.filter((_, i) => i !== idx) });
  };

  const handleOptionClick = (questionText, option) => {
    // Remove the answered question and send the option as a new transcript
    setBill((prev) => ({
      ...prev,
      questions: prev.questions.filter((q) => q.text !== questionText),
    }));
    sendToAgent(option);
  };

  const handleClear = () => {
    setFinalTranscript("");
    setInterimTranscript("");
    setSpeechError("");
    setAgentError("");
  };

  // ── Confirm Order ──────────────────────────────────────────────────────────
  const handleConfirmOrder = async () => {
    if (bill.items.length === 0 || confirming || loading) return;
    setConfirming(true);
    setConfirmError("");

    try {
      const resp = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: bill.items.map((i) => ({
            product_id: i.product_id,
            qty: i.qty,
            unit: i.unit,
          })),
          payment_method: paymentMethod,
        }),
      });

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        setConfirmError(data.error || `Could not confirm order (${resp.status})`);
        return;
      }

      setConfirmedOrder(data);
      setBill({ items: [], questions: [], unknown: [], total: 0 });
      setFinalTranscript("");
      setInterimTranscript("");
    } catch {
      setConfirmError("Could not reach server to confirm order.");
    } finally {
      setConfirming(false);
    }
  };

  const liveTranscript = [finalTranscript, interimTranscript].filter(Boolean).join(" ");
  const aiReady = health?.ai === "ready";

  // Speech mode label for the badge
  const speechLabel = useSarvam ? "Sarvam AI" : "Browser";

  return (
    <div className="min-h-screen bg-orange-50 flex flex-col">
      {/* Top Bar */}
      <header className="bg-white border-b border-orange-100 px-4 sm:px-6 py-4">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="text-sm font-medium text-orange-700 hover:text-orange-900 bg-orange-100 px-3 py-2 rounded-xl transition-colors"
            >
              ← Home
            </Link>
            <h1 className="text-xl sm:text-2xl font-bold text-gray-900">
              🛒 VoiceFirst Counter
            </h1>
          </div>

          {health && (
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`text-sm font-semibold px-3 py-1.5 rounded-full ${
                  aiReady
                    ? "bg-green-100 text-green-800"
                    : "bg-amber-100 text-amber-800 border border-amber-200"
                }`}
              >
                {aiReady ? "AI agent: ready" : "AI agent: key not set"}
              </span>
              <span
                className={`text-xs font-medium px-2.5 py-1.5 rounded-full ${
                  useSarvam
                    ? "bg-purple-100 text-purple-800"
                    : "bg-gray-100 text-gray-700"
                }`}
              >
                🎤 Speech: {speechLabel}
              </span>
            </div>
          )}
        </div>
      </header>

      {/* AI Key Not Set Banner */}
      {agentError && (
        <div className="max-w-6xl w-full mx-auto px-4 sm:px-6 mt-4">
          <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-start gap-3">
            <span className="text-xl">⚠️</span>
            <div>
              <p className="font-semibold text-red-800">{agentError}</p>
              {agentError.toLowerCase().includes("key not set") && (
                <p className="text-sm text-red-700 mt-1">
                  Set <code className="bg-red-100 px-1.5 py-0.5 rounded text-xs">GEMINI_API_KEY</code>{" "}
                  in your <code className="bg-red-100 px-1.5 py-0.5 rounded text-xs">.env</code> file
                  and restart the container.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Left Panel: Voice + Text Fallback */}
        <section className="bg-white rounded-2xl shadow-sm border border-orange-100 p-6 flex flex-col gap-6">
          <div className="text-center">
            <h2 className="text-xl font-bold text-gray-900">Speak Your Order</h2>
            <p className="text-sm text-gray-500 mt-1">
              e.g. &ldquo;2 kg Ponni rice, 1 litre Gold Winner oil, 1 kg sugar&rdquo;
            </p>
          </div>

          {/* Mic Button or Friendly Unsupported Message */}
          {canSpeak ? (
            <div className="flex flex-col items-center gap-3 py-2">
              <button
                type="button"
                onClick={toggleListening}
                disabled={loading}
                aria-label={isListening ? "Stop listening" : "Start voice order"}
                className={`w-32 h-32 rounded-full flex flex-col items-center justify-center text-white font-bold shadow-lg transition-all active:scale-95 disabled:opacity-50 ${
                  isListening
                    ? "bg-red-500 hover:bg-red-600 ring-8 ring-red-200 animate-pulse"
                    : useSarvam
                      ? "bg-purple-500 hover:bg-purple-600 ring-8 ring-purple-100"
                      : "bg-orange-500 hover:bg-orange-600 ring-8 ring-orange-100"
                }`}
              >
                <span className="text-4xl mb-1">{isListening ? "⏹️" : "🎙️"}</span>
                <span className="text-sm">{isListening ? "Stop" : "Tap to Speak"}</span>
              </button>
              <span className="text-sm font-medium text-gray-600">
                {loading
                  ? "Processing…"
                  : isListening
                    ? useSarvam
                      ? "Recording (Sarvam AI)…"
                      : "Listening (en-IN)…"
                    : "Ready for voice input"}
              </span>
            </div>
          ) : (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-center text-amber-900">
              <p className="font-semibold text-base">Voice input is not supported in this browser</p>
              <p className="text-sm mt-1 text-amber-800">
                Please use Chrome/Edge for voice, or type your order in the box below.
              </p>
            </div>
          )}

          {speechError && (
            <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl p-3">
              {speechError}
            </div>
          )}

          {/* Loading Indicator */}
          {loading && (
            <div className="flex items-center justify-center gap-3 py-2">
              <div className="w-5 h-5 border-2 border-orange-400 border-t-transparent rounded-full animate-spin" />
              <span className="text-sm font-medium text-orange-700">
                {useSarvam && isListening === false && loading
                  ? "Transcribing with Sarvam AI…"
                  : "AI agent is thinking…"}
              </span>
            </div>
          )}

          {/* Live Transcript Box */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-sm font-semibold text-gray-700">Live Transcript</label>
              {liveTranscript && (
                <button
                  type="button"
                  onClick={handleClear}
                  className="text-xs font-medium text-gray-500 hover:text-gray-800 underline"
                >
                  Clear
                </button>
              )}
            </div>
            <div className="min-h-[96px] rounded-xl border border-gray-200 bg-gray-50 p-4 text-lg text-gray-800 leading-relaxed">
              {liveTranscript ? (
                <>
                  <span>{finalTranscript}</span>
                  {interimTranscript && (
                    <span className="text-gray-400 italic">
                      {finalTranscript ? " " : ""}
                      {interimTranscript}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-gray-400 text-base">
                  Your spoken or typed items will appear here…
                </span>
              )}
            </div>
          </div>

          {/* Text Input Fallback */}
          <form onSubmit={handleTextSubmit} className="flex flex-col gap-3">
            <label htmlFor="order-text" className="text-sm font-semibold text-gray-700">
              Or Type Your Order
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                id="order-text"
                type="text"
                value={typedOrder}
                onChange={(e) => setTypedOrder(e.target.value)}
                disabled={loading}
                placeholder="Type items, e.g. 2 kg arisi, 1 tata salt"
                className="flex-1 rounded-xl border border-gray-300 px-4 py-3.5 text-base focus:outline-none focus:ring-2 focus:ring-orange-400 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={loading}
                className="px-6 py-3.5 rounded-xl bg-amber-700 hover:bg-amber-800 text-white font-semibold text-base transition-colors whitespace-nowrap disabled:opacity-50"
              >
                {loading ? "Sending…" : "Send"}
              </button>
            </div>
          </form>
        </section>

        {/* Right Panel: Bill Table + Questions + Unknown */}
        <section className="bg-white rounded-2xl shadow-sm border border-orange-100 p-6 flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xl font-bold text-gray-900">Your Bill</h2>
            <span className="text-sm text-gray-500">
              {bill.items.length} {bill.items.length === 1 ? "item" : "items"}
            </span>
          </div>

          {/* Questions — clarification chips */}
          {bill.questions && bill.questions.length > 0 && (
            <div className="mb-4 space-y-3">
              {bill.questions.map((q, qi) => (
                <div
                  key={qi}
                  className="bg-blue-50 border border-blue-200 rounded-xl p-4 vf-row-in"
                >
                  <p className="font-medium text-blue-900 text-sm mb-2">🤔 {q.text}</p>
                  <div className="flex flex-wrap gap-2">
                    {q.options.map((opt, oi) => (
                      <button
                        key={oi}
                        type="button"
                        onClick={() => handleOptionClick(q.text, opt)}
                        disabled={loading}
                        className="px-4 py-2 rounded-full bg-blue-100 hover:bg-blue-200 text-blue-800 text-sm font-semibold transition-colors disabled:opacity-50"
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Unknown items — red flags */}
          {bill.unknown && bill.unknown.length > 0 && (
            <div className="mb-4 space-y-2">
              {bill.unknown.map((item, ui) => (
                <div
                  key={ui}
                  className="flex items-center justify-between bg-red-50 border border-red-200 rounded-xl px-4 py-3 vf-row-in"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-red-500">🚩</span>
                    <span className="text-sm font-medium text-red-800">
                      Not found: &ldquo;{item}&rdquo;
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeUnknown(ui)}
                    className="text-xs font-medium text-red-600 hover:text-red-900 bg-red-100 hover:bg-red-200 px-2.5 py-1 rounded-lg transition-colors"
                  >
                    Dismiss
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Bill table */}
          <div className="overflow-x-auto border border-gray-200 rounded-xl">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200 text-xs sm:text-sm font-semibold text-gray-600 uppercase tracking-wide">
                  <th className="py-3 px-4">Item</th>
                  <th className="py-3 px-3 text-center">Qty</th>
                  <th className="py-3 px-3 text-right">Price</th>
                  <th className="py-3 px-3 text-right">Total</th>
                  <th className="py-3 px-2 text-center w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 text-base">
                {bill.items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-16 px-4 text-center text-gray-400">
                      <div className="text-3xl mb-2">🧾</div>
                      <p className="font-medium text-gray-500">Bill is empty</p>
                      <p className="text-sm mt-1">Speak or type an order to add items here.</p>
                    </td>
                  </tr>
                ) : (
                  bill.items.map((item) => (
                    <tr key={item.product_id} className="vf-row-in">
                      <td className="py-3 px-4 font-medium text-gray-900 text-sm">
                        {item.name}
                        <span className="block text-xs text-gray-400 mt-0.5">
                          per {item.unit}
                        </span>
                      </td>
                      <td className="py-3 px-2 text-center">
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => adjustQty(item.product_id, item.unit === "piece" || item.unit === "pack" ? -1 : -0.5)}
                            className="w-7 h-7 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-sm flex items-center justify-center transition-colors"
                          >
                            −
                          </button>
                          <span className="text-sm font-semibold w-10 text-center">
                            {item.qty}{" "}
                            <span className="text-xs text-gray-400">{item.unit}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => adjustQty(item.product_id, item.unit === "piece" || item.unit === "pack" ? 1 : 0.5)}
                            className="w-7 h-7 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-sm flex items-center justify-center transition-colors"
                          >
                            +
                          </button>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right text-gray-700 text-sm">
                        ₹{Number(item.unit_price).toFixed(2)}
                      </td>
                      <td className="py-3 px-3 text-right font-semibold text-gray-900 text-sm">
                        ₹{Number(item.line_total).toFixed(2)}
                      </td>
                      <td className="py-3 px-2 text-center">
                        <button
                          type="button"
                          onClick={() => removeItem(item.product_id)}
                          title="Remove"
                          className="text-red-400 hover:text-red-600 transition-colors text-lg"
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Grand Total */}
          <div className="mt-6 pt-4 border-t border-gray-200 flex items-center justify-between">
            <span className="text-lg sm:text-xl font-bold text-gray-800">Grand Total</span>
            <span
              key={totalKey}
              className="text-2xl sm:text-3xl font-extrabold text-orange-600 vf-pulse-total"
            >
              ₹{bill.total.toFixed(2)}
            </span>
          </div>

          {/* Confirmed Order Banner */}
          {confirmedOrder && (
            <div className="mt-5 bg-green-50 border border-green-200 rounded-2xl p-4 vf-row-in">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-base font-bold text-green-900">
                    ✅ Order #{confirmedOrder.id} Confirmed!
                  </p>
                  <p className="text-sm text-green-800 mt-0.5">
                    Total: ₹{Number(confirmedOrder.total).toFixed(2)} ·{" "}
                    {confirmedOrder.payment_method === "upi" ? "📱 UPI" : "💵 Cash"} · Status:{" "}
                    <span className="font-semibold">{confirmedOrder.status}</span>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setConfirmedOrder(null)}
                  className="text-xs font-semibold text-green-700 hover:text-green-900 bg-green-100 px-3 py-1.5 rounded-lg"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {confirmError && (
            <div className="mt-4 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl p-3">
              {confirmError}
            </div>
          )}

          {/* Payment Choice & Confirm Order */}
          {bill.items.length > 0 && (
            <div className="mt-5 pt-4 border-t border-gray-100 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-semibold text-gray-700">Payment</span>
                <div className="flex gap-2">
                  {[
                    { id: "cash", label: "💵 Cash" },
                    { id: "upi", label: "📱 UPI" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setPaymentMethod(opt.id)}
                      disabled={confirming}
                      className={`px-4 py-2 rounded-xl text-sm font-semibold border transition-colors ${
                        paymentMethod === opt.id
                          ? "bg-orange-100 border-orange-400 text-orange-900"
                          : "bg-gray-50 border-gray-200 text-gray-600 hover:bg-gray-100"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={handleConfirmOrder}
                disabled={confirming || loading}
                className="w-full py-4 rounded-xl bg-green-600 hover:bg-green-700 text-white font-bold text-lg shadow-sm transition-colors disabled:opacity-50"
              >
                {confirming ? "Confirming…" : `Confirm Order · ₹${bill.total.toFixed(2)}`}
              </button>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
