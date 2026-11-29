import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Banknote,
  CheckCircle2,
  Flag,
  HelpCircle,
  Mic,
  Minus,
  Plus,
  Receipt,
  Send,
  ShoppingBasket,
  Smartphone,
  Square,
  Volume2,
  X,
} from "lucide-react";

const SpeechRecognition =
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null;

const GREETINGS = {
  "en-IN": "Vanakkam! Welcome to our shop. What would you like today?",
  "ta-IN": "வணக்கம்! எங்கள் கடைக்கு நல்வரவு. இன்று உங்களுக்கு என்ன வேண்டும்?",
  "ml-IN": "നമസ്കാരം! ഞങ്ങളുടെ കടയിലേക്ക് സ്വാഗതം. ഇന്ന് എന്താണ് വേണ്ടത്?",
  "hi-IN": "नमस्ते! हमारी दुकान में आपका स्वागत है। आज आपको क्या चाहिए?",
};

const LANGUAGES = [
  { code: "en-IN", label: "English" },
  { code: "ta-IN", label: "தமிழ்" },
  { code: "ml-IN", label: "മലയാളം" },
  { code: "hi-IN", label: "हिन्दी" },
];

const formatINR = (amount) =>
  `₹${Number(amount || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

// ── CSS animations (injected once) ───────────────────────────────────────────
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
    @keyframes vf-row-flash {
      0%   { background-color: #FFF3B0; }
      100% { background-color: transparent; }
    }
    .vf-row-flash { animation: vf-row-flash 1.1s ease-out; }
    @keyframes vf-pulse-total {
      0%,100% { transform:scale(1); }
      50%     { transform:scale(1.06); }
    }
    .vf-pulse-total { animation: vf-pulse-total .4s ease-in-out; }
    @keyframes vf-wave {
      0%,100% { transform:scaleY(0.35); }
      50%     { transform:scaleY(1); }
    }
    .vf-wave-bar { animation: vf-wave 0.7s ease-in-out infinite; transform-origin: center; }
  `;
  document.head.appendChild(s);
}

export default function Customer() {
  const [health, setHealth] = useState(null);
  const [language, setLanguage] = useState("en-IN");
  // convState: "idle" | "listening" | "thinking" | "speaking"
  const [convState, setConvState] = useState("idle");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [speechError, setSpeechError] = useState("");
  const [typedOrder, setTypedOrder] = useState("");
  const [messages, setMessages] = useState([]);

  // Bill state from agent
  const [bill, setBill] = useState({ items: [], questions: [], unknown: [], total: 0 });
  const [activeQuestionId, setActiveQuestionId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [agentError, setAgentError] = useState("");
  const [totalKey, setTotalKey] = useState(0);
  const [flashedMap, setFlashedMap] = useState({});

  // Order confirmation state
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState("");
  const [confirmedOrder, setConfirmedOrder] = useState(null);

  // Refs to avoid stale closures inside async audio/speech callbacks
  const activeRef = useRef(false);
  const isSpeakingRef = useRef(false);
  const billRef = useRef(bill);
  billRef.current = bill;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const orderStateRef = useRef("ordering");
  const paymentMethodRef = useRef(paymentMethod);
  paymentMethodRef.current = paymentMethod;

  const recognitionRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const streamRef = useRef(null);
  const audioRef = useRef(null);
  const silenceMonitorRef = useRef(null);
  const bargeInCleanupRef = useRef(null);
  const speakResolveRef = useRef(null);
  const chatEndRef = useRef(null);
  const startListeningRef = useRef(null);

  // Phrase-by-phrase queue & 1.5s pause-before-speak refs
  const queueRef = useRef([]);
  const processingQueueRef = useRef(false);
  const lastSpeechAtRef = useRef(0);
  const hasInterimRef = useRef(false);
  const speakTimerRef = useRef(null);
  const pendingReplyRef = useRef(null);

  const useSarvam = health?.speech === "sarvam";
  const hasBrowserSpeech = !!SpeechRecognition;
  const canSpeak = useSarvam || hasBrowserSpeech;

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ status: "error", ai: "key not set", speech: "browser" }));
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, interimTranscript]);

  const markChangedRows = useCallback((prevItems, nextItems) => {
    const prevByKey = new Map(
      prevItems.map((it, i) => [it.product_id ?? `p-${it.question_id || i}`, it]),
    );
    const nextFlashes = {};
    nextItems.forEach((it, i) => {
      const k = it.product_id ?? `p-${it.question_id || i}`;
      const old = prevByKey.get(k);
      if (old && (old.qty !== it.qty || old.status !== it.status || old.name !== it.name)) {
        nextFlashes[k] = Date.now();
      }
    });
    if (Object.keys(nextFlashes).length > 0) {
      setFlashedMap((prev) => ({ ...prev, ...nextFlashes }));
    }
  }, []);

  const stopBargeInMonitor = useCallback(() => {
    if (bargeInCleanupRef.current) {
      bargeInCleanupRef.current();
      bargeInCleanupRef.current = null;
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    isSpeakingRef.current = false;
    stopBargeInMonitor();
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    pendingReplyRef.current = null;
    try {
      if (audioRef.current) {
        audioRef.current.onended = null;
        audioRef.current.onerror = null;
        audioRef.current.pause();
        audioRef.current = null;
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // ignore cleanup errors
    }
    if (speakResolveRef.current) {
      const resolve = speakResolveRef.current;
      speakResolveRef.current = null;
      resolve();
    }
  }, [stopBargeInMonitor]);

  // Light voice-activity check while assistant speaks (barge-in)
  const startBargeInMonitor = useCallback(async () => {
    stopBargeInMonitor();
    if (!activeRef.current || !isSpeakingRef.current) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return;

    const speakStartedAt = Date.now();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (!activeRef.current || !isSpeakingRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const dataArr = new Uint8Array(analyser.fftSize);

      let loudTicks = 0;
      const timer = setInterval(() => {
        if (!isSpeakingRef.current || !activeRef.current) return;
        if (Date.now() - speakStartedAt < 300) return;

        analyser.getByteTimeDomainData(dataArr);
        let sum = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const v = (dataArr[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / dataArr.length);
        if (rms > 0.045) {
          loudTicks += 1;
          if (loudTicks >= 2 || rms > 0.07) {
            stopSpeaking();
          }
        } else {
          loudTicks = 0;
        }
      }, 100);

      bargeInCleanupRef.current = () => {
        clearInterval(timer);
        stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => {});
      };
    } catch {
      // ignore if mic cannot be opened for barge-in
    }
  }, [stopBargeInMonitor, stopSpeaking]);

  const stopListening = useCallback(() => {
    if (silenceMonitorRef.current) {
      silenceMonitorRef.current();
      silenceMonitorRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
      mediaRecorderRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setInterimTranscript("");
  }, []);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      stopSpeaking();
      stopListening();
    };
  }, [stopSpeaking, stopListening]);

  // ── Speak text and resolve Promise when finished ───────────────────────────
  const speakWithBrowser = useCallback((text, lang) => {
    return new Promise((resolve) => {
      speakResolveRef.current = resolve;
      const finish = () => {
        if (speakResolveRef.current === resolve) speakResolveRef.current = null;
        resolve();
      };
      try {
        if (typeof window === "undefined" || !("speechSynthesis" in window)) {
          finish();
          return;
        }
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        const targetLang = lang || "en-IN";
        utterance.lang = targetLang;
        const voices = window.speechSynthesis.getVoices?.() || [];
        const prefix = targetLang.split("-")[0].toLowerCase();
        const match =
          voices.find((v) => v.lang?.toLowerCase() === targetLang.toLowerCase()) ||
          voices.find((v) => v.lang?.toLowerCase().startsWith(prefix));
        if (match) {
          utterance.voice = match;
        }
        utterance.onend = finish;
        utterance.onerror = finish;
        window.speechSynthesis.speak(utterance);
      } catch {
        finish();
      }
    });
  }, []);

  const speakReply = useCallback(
    async (text, lang = "en-IN") => {
      if (!text || !text.trim()) return;
      stopSpeaking();
      stopListening();
      isSpeakingRef.current = true;
      setConvState("speaking");

      if (activeRef.current) {
        startBargeInMonitor();
      }

      try {
        if (useSarvam) {
          try {
            const resp = await fetch("/api/tts", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text, language: lang }),
            });
            if (resp.ok && isSpeakingRef.current) {
              const blob = await resp.blob();
              const url = URL.createObjectURL(blob);
              await new Promise((resolve) => {
                speakResolveRef.current = resolve;
                const audio = new Audio(url);
                audioRef.current = audio;
                const done = () => {
                  URL.revokeObjectURL(url);
                  if (audioRef.current === audio) audioRef.current = null;
                  if (speakResolveRef.current === resolve) speakResolveRef.current = null;
                  resolve();
                };
                audio.onended = done;
                audio.onerror = async () => {
                  done();
                  if (isSpeakingRef.current) {
                    await speakWithBrowser(text, lang);
                  }
                };
                audio.play().catch(async () => {
                  done();
                  if (isSpeakingRef.current) {
                    await speakWithBrowser(text, lang);
                  }
                });
              });
              return;
            }
          } catch {
            // fall through to browser speechSynthesis
          }
        }

        if (isSpeakingRef.current) {
          await speakWithBrowser(text, lang);
        }
      } finally {
        isSpeakingRef.current = false;
        speakResolveRef.current = null;
        stopBargeInMonitor();
      }
    },
    [useSarvam, stopSpeaking, stopListening, startBargeInMonitor, stopBargeInMonitor, speakWithBrowser],
  );

  // ── Schedule speaking only after customer has paused for ~1.5s ─────────────
  const scheduleSpeakAfterPause = useCallback(() => {
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }

    const attemptSpeak = async () => {
      speakTimerRef.current = null;
      const pending = pendingReplyRef.current;
      if (!pending) return;

      if (processingQueueRef.current || queueRef.current.length > 0 || hasInterimRef.current) {
        speakTimerRef.current = setTimeout(attemptSpeak, 300);
        return;
      }

      const elapsed = Date.now() - lastSpeechAtRef.current;
      if (elapsed < 1500) {
        speakTimerRef.current = setTimeout(attemptSpeak, 1500 - elapsed + 30);
        return;
      }

      pendingReplyRef.current = null;
      await speakReply(pending.text, pending.language);

      if (activeRef.current && !isSpeakingRef.current) {
        startListeningRef.current?.();
      } else if (!isSpeakingRef.current) {
        setConvState("idle");
      }
    };

    const elapsed = Date.now() - lastSpeechAtRef.current;
    const waitMs = Math.max(0, 1500 - elapsed);
    speakTimerRef.current = setTimeout(attemptSpeak, waitMs);
  }, [speakReply]);

  // ── Process queued phrases sequentially (never overlapping) ────────────────
  const drainQueue = useCallback(async () => {
    if (processingQueueRef.current) return;
    processingQueueRef.current = true;

    try {
      while (queueRef.current.length > 0) {
        const { text, overrideQuestionId, overrideLanguage } = queueRef.current.shift();
        const requestLang = overrideLanguage || language;
        const recentTurns = messagesRef.current
          .slice(-6)
          .map((m) => ({ role: m.role, text: m.text }));
        const nextCustomerMsg = { role: "customer", text };
        messagesRef.current = [...messagesRef.current, nextCustomerMsg];
        setMessages((prev) => [...prev, nextCustomerMsg]);
        setLoading(true);
        if (!activeRef.current || !useSarvam) {
          setConvState("thinking");
        }
        setAgentError("");

        const currentBill = billRef.current;
        const activeQId =
          overrideQuestionId !== undefined
            ? overrideQuestionId
            : currentBill.questions && currentBill.questions.length > 0
              ? currentBill.questions[0].id
              : null;

        try {
          const resp = await fetch("/api/agent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              transcript: text,
              bill: currentBill,
              recent_turns: recentTurns,
              active_question_id: activeQId,
              language: requestLang,
              state: orderStateRef.current,
              payment_method: paymentMethodRef.current,
            }),
          });

          if (resp.status === 429) {
            const data = await resp.json().catch(() => ({}));
            setAgentError(data.error || "Too many requests. Please wait a moment.");
            queueRef.current = [];
            activeRef.current = false;
            setConvState("idle");
            return;
          }
          if (resp.status === 503) {
            const data = await resp.json();
            setAgentError(data.error || "AI key not set");
            queueRef.current = [];
            activeRef.current = false;
            setConvState("idle");
            return;
          }
          if (resp.status === 504) {
            setAgentError("AI agent timed out. Try a shorter request.");
            queueRef.current = [];
            activeRef.current = false;
            setConvState("idle");
            return;
          }
          if (!resp.ok) {
            setAgentError(`Agent error (${resp.status})`);
            queueRef.current = [];
            activeRef.current = false;
            setConvState("idle");
            return;
          }

          const data = await resp.json();
          const updated = data.bill || data;
          const prevTotal = currentBill.total;
          orderStateRef.current = data.state || "ordering";

          if (data.state === "done" && data.order_id) {
            setConfirmedOrder({
              id: data.order_id,
              total: updated.total,
              payment_method: paymentMethodRef.current,
              status: "New",
            });
            const emptyBill = { items: [], questions: [], unknown: [], total: 0 };
            setBill(emptyBill);
            billRef.current = emptyBill;
            setActiveQuestionId(null);
            activeRef.current = false;
            orderStateRef.current = "ordering";
          } else {
            markChangedRows(currentBill.items || [], updated.items || []);
            setBill(updated);
            billRef.current = updated;
            setActiveQuestionId(
              data.active_question_id ?? (updated.questions?.[0]?.id ?? null),
            );
            if (updated.total !== prevTotal) {
              setTotalKey((k) => k + 1);
            }
          }

          if (typeof data.reply === "string" && data.reply.trim()) {
            const assistantMsg = { role: "assistant", text: data.reply };
            messagesRef.current = [...messagesRef.current, assistantMsg];
            setMessages((prev) => [...prev, assistantMsg]);
            pendingReplyRef.current = {
              text: data.reply,
              language: data.language || language,
            };
          }
        } catch {
          setAgentError("Could not reach the server.");
          queueRef.current = [];
          activeRef.current = false;
          setConvState("idle");
          return;
        } finally {
          setLoading(false);
        }
      }
    } finally {
      processingQueueRef.current = false;
    }

    if (pendingReplyRef.current) {
      if (activeRef.current) {
        scheduleSpeakAfterPause();
      } else {
        const pending = pendingReplyRef.current;
        pendingReplyRef.current = null;
        await speakReply(pending.text, pending.language);
        setConvState("idle");
      }
    } else if (activeRef.current && !isSpeakingRef.current) {
      startListeningRef.current?.();
    } else if (!isSpeakingRef.current) {
      setConvState("idle");
    }
  }, [language, useSarvam, markChangedRows, scheduleSpeakAfterPause, speakReply]);

  const sendToAgent = useCallback(
    async (transcript, overrideQuestionId = undefined, overrideLanguage = undefined) => {
      const text = transcript.trim();
      if (!text) return;
      if (speakTimerRef.current) {
        clearTimeout(speakTimerRef.current);
        speakTimerRef.current = null;
      }
      queueRef.current.push({ text, overrideQuestionId, overrideLanguage });
      await drainQueue();
    },
    [drainQueue],
  );

  // ── Sarvam: transcribe recorded blob and feed to agent ─────────────────────
  const sendAudioToSarvam = useCallback(
    async (audioBlob) => {
      if (!audioBlob || audioBlob.size === 0) {
        if (activeRef.current && !isSpeakingRef.current) startListeningRef.current?.();
        return;
      }

      setLoading(true);
      setConvState("thinking");
      setAgentError("");
      setSpeechError("");

      try {
        const formData = new FormData();
        formData.append("file", audioBlob, "audio.webm");
        formData.append("language", language);

        const resp = await fetch("/api/speech", {
          method: "POST",
          body: formData,
        });

        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          setSpeechError(data.error || `Speech API error (${resp.status})`);
          setLoading(false);
          setConvState("idle");
          activeRef.current = false;
          return;
        }

        const data = await resp.json();
        const transcript = data.transcript || data.text || "";

        if (!transcript.trim()) {
          setLoading(false);
          if (activeRef.current && !isSpeakingRef.current) {
            startListeningRef.current?.();
          } else {
            setConvState("idle");
          }
          return;
        }

        await sendToAgent(transcript);
      } catch {
        setSpeechError("Could not reach the speech server.");
        setLoading(false);
        setConvState("idle");
        activeRef.current = false;
      }
    },
    [language, sendToAgent],
  );

  // ── Start Listening (Sarvam MediaRecorder or Browser Web Speech) ───────────
  const startListening = useCallback(async () => {
    if (isSpeakingRef.current || !activeRef.current) return;

    stopListening();
    setSpeechError("");
    setAgentError("");
    setConvState("listening");

    if (useSarvam) {
      audioChunksRef.current = [];
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (!activeRef.current || isSpeakingRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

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
          if (silenceMonitorRef.current) {
            silenceMonitorRef.current();
            silenceMonitorRef.current = null;
          }
          stream.getTracks().forEach((t) => t.stop());
          if (streamRef.current === stream) streamRef.current = null;

          const blob = new Blob(audioChunksRef.current, {
            type: recorder.mimeType || "audio/webm",
          });
          audioChunksRef.current = [];
          if (activeRef.current) {
            sendAudioToSarvam(blob);
          }
        };

        recorder.onerror = () => {
          setSpeechError("Recording error. Please try again.");
          stopListening();
          activeRef.current = false;
          setConvState("idle");
        };

        recorder.start();

        try {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            const ctx = new AudioCtx();
            const src = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 512;
            src.connect(analyser);
            const dataArr = new Uint8Array(analyser.fftSize);
            let spoke = false;
            let lastSound = Date.now();
            const timer = setInterval(() => {
              if (recorder.state !== "recording") return;
              analyser.getByteTimeDomainData(dataArr);
              let sum = 0;
              for (let i = 0; i < dataArr.length; i++) {
                const v = (dataArr[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / dataArr.length);
              if (rms > 0.025) {
                spoke = true;
                lastSound = Date.now();
                lastSpeechAtRef.current = lastSound;
                if (speakTimerRef.current) {
                  clearTimeout(speakTimerRef.current);
                  speakTimerRef.current = null;
                }
              } else if (spoke && Date.now() - lastSound >= 1200) {
                recorder.stop();
              }
            }, 150);
            silenceMonitorRef.current = () => {
              clearInterval(timer);
              ctx.close().catch(() => {});
            };
          }
        } catch {
          // manual Send phrase button still works
        }
      } catch (err) {
        activeRef.current = false;
        setConvState("idle");
        if (err.name === "NotAllowedError") {
          setSpeechError("Microphone permission denied. Please allow mic access or type below.");
        } else {
          setSpeechError("Could not access microphone. Please try again or type below.");
        }
      }
      return;
    }

    if (!SpeechRecognition) {
      activeRef.current = false;
      setConvState("idle");
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = language || "en-IN";
    recognition.interimResults = true;
    recognition.continuous = true;

    recognition.onresult = (event) => {
      lastSpeechAtRef.current = Date.now();
      if (speakTimerRef.current) {
        clearTimeout(speakTimerRef.current);
        speakTimerRef.current = null;
      }

      let interimChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const text = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          const finalPhrase = text.trim();
          if (finalPhrase) {
            sendToAgent(finalPhrase);
          }
        } else {
          interimChunk += text;
        }
      }
      hasInterimRef.current = Boolean(interimChunk.trim());
      setInterimTranscript(interimChunk);
    };

    recognition.onerror = (event) => {
      if (event.error === "not-allowed") {
        setSpeechError("Microphone permission denied. Please allow mic access or type below.");
        activeRef.current = false;
        setConvState("idle");
      } else if (event.error !== "aborted" && event.error !== "no-speech") {
        setSpeechError(`Speech error: ${event.error}. You can type your order below.`);
        activeRef.current = false;
        setConvState("idle");
      }
    };

    recognition.onend = () => {
      hasInterimRef.current = false;
      setInterimTranscript("");
      if (!activeRef.current) {
        setConvState("idle");
        return;
      }
      if (!isSpeakingRef.current) {
        startListeningRef.current?.();
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
  }, [useSarvam, language, stopListening, sendAudioToSarvam, sendToAgent]);

  startListeningRef.current = startListening;

  // ── Start / Stop Order Conversation ────────────────────────────────────────
  const handleStartOrder = async () => {
    if (!canSpeak || convState !== "idle") return;
    setSpeechError("");
    setAgentError("");
    setConfirmedOrder(null);
    orderStateRef.current = "ordering";
    activeRef.current = true;

    const greeting = GREETINGS[language] || GREETINGS["en-IN"];
    setMessages((prev) => [...prev, { role: "assistant", text: greeting }]);
    await speakReply(greeting, language);

    if (activeRef.current && !isSpeakingRef.current) {
      startListening();
    }
  };

  const handleStopOrder = () => {
    activeRef.current = false;
    stopSpeaking();
    stopListening();
    setConvState("idle");
  };

  const handleFinishPhrase = () => {
    if (useSarvam && mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") {
      mediaRecorderRef.current.stop();
    } else if (recognitionRef.current) {
      recognitionRef.current.stop();
    }
  };

  // ── Text submit ────────────────────────────────────────────────────────────
  const handleTextSubmit = (e) => {
    e.preventDefault();
    const trimmed = typedOrder.trim();
    if (!trimmed || loading) return;
    setTypedOrder("");
    sendToAgent(trimmed);
  };

  // ── Tap corrections ────────────────────────────────────────────────────────
  const adjustQty = (productId, delta) => {
    const idx = bill.items.findIndex((i) => i.product_id === productId);
    if (idx === -1) return;
    const item = bill.items[idx];
    const newQty = Math.round((item.qty + delta) * 100) / 100;
    if (newQty <= 0) {
      removeItem(idx);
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
    markChangedRows(bill.items, updated.items);
    setBill(updated);
    setTotalKey((k) => k + 1);
  };

  const removeItem = (idx) => {
    const target = bill.items[idx];
    const items = bill.items.filter((_, i) => i !== idx);
    const questions = target?.question_id
      ? bill.questions.filter((q) => q.id !== target.question_id)
      : bill.questions;
    const total = Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
    setBill({ ...bill, items, questions, total });
    setTotalKey((k) => k + 1);
  };

  const removeUnknown = (idx) => {
    setBill({ ...bill, unknown: bill.unknown.filter((_, i) => i !== idx) });
  };

  const handleOptionClick = (questionId, optionLabel) => {
    sendToAgent(optionLabel, questionId);
  };

  const handleClear = () => {
    handleStopOrder();
    setMessages([]);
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

      handleStopOrder();
      setConfirmedOrder(data);
      setBill({ items: [], questions: [], unknown: [], total: 0 });
      setInterimTranscript("");
    } catch {
      setConfirmError("Could not reach server to confirm order.");
    } finally {
      setConfirming(false);
    }
  };

  const aiReady = health?.ai === "ready";
  const speechLabel = useSarvam ? "Sarvam AI" : "Browser";

  return (
    <div className="min-h-screen bg-[#FFF9EF] text-gray-900 flex flex-col">
      {/* Top Bar */}
      <header className="bg-white/95 backdrop-blur border-b border-[#1F6F50]/10 px-4 sm:px-6 py-3.5 sticky top-0 z-20">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#1F6F50] hover:bg-[#1F6F50]/10 bg-[#EAF4EF] px-3 py-2 rounded-2xl transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Home</span>
            </Link>
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-2xl bg-[#1F6F50] text-white flex items-center justify-center shadow-sm">
                <ShoppingBasket className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-lg sm:text-xl font-bold text-[#1F6F50] leading-tight">
                  Kural Angadi
                </h1>
                <p
                  className="text-[11px] font-medium text-[#1F6F50]/80 leading-tight"
                  style={{ fontFamily: '"Noto Sans Tamil", sans-serif' }}
                >
                  குரல் அங்காடி
                </p>
                <p className="text-xs text-gray-500">Voice-first grocery billing</p>
              </div>
            </div>
          </div>

          {health && (
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`text-xs font-semibold px-3 py-1.5 rounded-full border ${
                  aiReady
                    ? "bg-[#EAF4EF] text-[#1F6F50] border-[#1F6F50]/20"
                    : "bg-[#FFF7D6] text-amber-900 border-[#F2B705]/50"
                }`}
              >
                {aiReady ? "AI agent: ready" : "AI agent: key not set"}
              </span>
              <span className="text-xs font-semibold px-3 py-1.5 rounded-full bg-gray-100 text-gray-700 border border-gray-200">
                Speech: {speechLabel}
              </span>
            </div>
          )}
        </div>
      </header>

      {/* AI Key Not Set / Error Banner */}
      {agentError && (
        <div className="max-w-6xl w-full mx-auto px-4 sm:px-6 mt-4">
          <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-start gap-3 shadow-sm">
            <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-red-900 text-sm">{agentError}</p>
              {agentError.toLowerCase().includes("key not set") && (
                <p className="text-xs text-red-700 mt-1">
                  Set <code className="bg-red-100 px-1.5 py-0.5 rounded">GEMINI_API_KEY</code> in
                  your <code className="bg-red-100 px-1.5 py-0.5 rounded">.env</code> file and
                  restart the container.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Two-Column Counter Workspace */}
      <main className="flex-1 max-w-6xl w-full mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Panel: Language Selector + Voice Assistant + Chat Bubbles */}
        <section className="lg:col-span-6 bg-white rounded-2xl shadow-[0_4px_24px_rgba(31,111,80,0.07)] border border-[#1F6F50]/10 p-5 sm:p-6 flex flex-col gap-5">
          {/* Language Selector */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-gray-100">
            <span className="text-xs font-semibold uppercase tracking-wider text-gray-500">
              Language
            </span>
            <div className="flex flex-wrap gap-1.5">
              {LANGUAGES.map((l) => {
                const selected = language === l.code;
                return (
                  <button
                    key={l.code}
                    type="button"
                    disabled={convState !== "idle"}
                    onClick={() => setLanguage(l.code)}
                    className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-all disabled:opacity-60 ${
                      selected
                        ? "bg-[#1F6F50] text-white shadow-sm"
                        : "bg-[#FFF9EF] text-gray-700 hover:bg-[#EAF4EF] border border-gray-200"
                    }`}
                  >
                    {l.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Voice Control Hub */}
          {canSpeak ? (
            <div className="flex flex-col items-center gap-3 py-2">
              {convState === "idle" ? (
                <button
                  type="button"
                  onClick={handleStartOrder}
                  disabled={loading}
                  className="px-9 py-4 rounded-full bg-[#1F6F50] hover:bg-[#18583F] text-white font-bold text-lg shadow-md ring-8 ring-[#F2B705]/25 transition-all active:scale-95 disabled:opacity-50 flex items-center gap-3"
                >
                  <Mic className="w-6 h-6 text-[#F2B705]" />
                  <span>Start order</span>
                </button>
              ) : (
                <div className="flex flex-col items-center gap-3">
                  {convState === "listening" && (
                    <button
                      type="button"
                      onClick={handleFinishPhrase}
                      title="Tap to send phrase now"
                      className="relative w-28 h-28 rounded-full bg-[#1F6F50] text-white flex flex-col items-center justify-center shadow-lg"
                    >
                      <span className="absolute inset-0 rounded-full ring-4 ring-[#F2B705] animate-ping opacity-40" />
                      <Mic className="w-8 h-8 relative z-10" />
                      <span className="text-xs font-bold mt-1 relative z-10">Listening…</span>
                    </button>
                  )}

                  {convState === "thinking" && (
                    <div className="w-28 h-28 rounded-full bg-[#FFF7D6] border-2 border-[#F2B705] flex flex-col items-center justify-center gap-2 shadow-inner">
                      <div className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-full bg-[#1F6F50] animate-bounce" />
                        <span
                          className="w-2.5 h-2.5 rounded-full bg-[#1F6F50] animate-bounce"
                          style={{ animationDelay: "150ms" }}
                        />
                        <span
                          className="w-2.5 h-2.5 rounded-full bg-[#1F6F50] animate-bounce"
                          style={{ animationDelay: "300ms" }}
                        />
                      </div>
                      <span className="text-xs font-bold text-gray-800">Thinking…</span>
                    </div>
                  )}

                  {convState === "speaking" && (
                    <div className="w-28 h-28 rounded-full bg-[#EAF4EF] border-2 border-[#1F6F50] flex flex-col items-center justify-center gap-2">
                      <div className="flex items-center gap-1 h-7">
                        {[0, 120, 240, 120, 0].map((delay, idx) => (
                          <span
                            key={idx}
                            className="w-1.5 h-6 rounded-full bg-[#1F6F50] vf-wave-bar"
                            style={{ animationDelay: `${delay}ms` }}
                          />
                        ))}
                      </div>
                      <span className="inline-flex items-center gap-1 text-xs font-bold text-[#1F6F50]">
                        <Volume2 className="w-3.5 h-3.5" />
                        Speaking…
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    {convState === "listening" && useSarvam && (
                      <button
                        type="button"
                        onClick={handleFinishPhrase}
                        className="px-4 py-2 rounded-full bg-[#F2B705] hover:bg-[#dca504] text-gray-900 text-xs font-bold transition-colors"
                      >
                        Send phrase
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleStopOrder}
                      className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-gray-900 hover:bg-black text-white text-xs font-bold transition-colors"
                    >
                      <Square className="w-3.5 h-3.5 fill-current" />
                      Stop
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="bg-[#FFF7D6] border border-[#F2B705]/50 rounded-2xl p-4 text-center text-gray-900">
              <p className="font-semibold text-sm">Voice input is not supported in this browser</p>
              <p className="text-xs mt-1 text-gray-600">
                Use Chrome or Edge for hands-free voice, or type your order below.
              </p>
            </div>
          )}

          {speechError && (
            <div className="bg-red-50 border border-red-200 text-red-700 text-xs font-medium rounded-2xl p-3">
              {speechError}
            </div>
          )}

          {/* Chat Bubbles */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                Conversation
              </span>
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={handleClear}
                  className="text-xs font-medium text-gray-500 hover:text-[#1F6F50] underline"
                >
                  Clear
                </button>
              )}
            </div>

            <div className="h-64 overflow-y-auto rounded-2xl border border-gray-200/80 bg-[#FFF9EF]/70 p-3.5 flex flex-col gap-2.5">
              {messages.length === 0 && !interimTranscript ? (
                <div className="m-auto text-center text-gray-400 text-sm px-4">
                  Tap <strong className="text-[#1F6F50]">Start order</strong> or type items below…
                </div>
              ) : (
                messages.map((m, idx) => (
                  <div
                    key={idx}
                    className={`max-w-[85%] px-4 py-2.5 rounded-2xl text-sm leading-snug vf-row-in shadow-xs ${
                      m.role === "customer"
                        ? "self-end bg-[#1F6F50] text-white rounded-br-sm"
                        : "self-start bg-white border border-[#1F6F50]/15 text-gray-900 rounded-bl-sm"
                    }`}
                  >
                    {m.text}
                  </div>
                ))
              )}

              {interimTranscript && (
                <div className="self-end max-w-[85%] px-4 py-2 rounded-2xl rounded-br-sm bg-[#1F6F50]/15 text-[#1F6F50] text-sm italic">
                  {interimTranscript}…
                </div>
              )}
              <div ref={chatEndRef} />
            </div>
          </div>

          {/* Text Input Fallback */}
          <form onSubmit={handleTextSubmit} className="flex gap-2.5">
            <input
              id="order-text"
              type="text"
              value={typedOrder}
              onChange={(e) => setTypedOrder(e.target.value)}
              disabled={loading}
              placeholder="Type items, e.g. 2 kg ponni arisi, 1 tata salt"
              className="flex-1 rounded-2xl border border-gray-200 bg-[#FFF9EF]/50 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-[#1F6F50] disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-5 py-3 rounded-2xl bg-[#1F6F50] hover:bg-[#18583F] text-white font-semibold text-sm transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
              <span>{loading ? "…" : "Send"}</span>
            </button>
          </form>
        </section>

        {/* Right Panel: Receipt-Style Bill */}
        <section className="lg:col-span-6 bg-white rounded-2xl shadow-[0_4px_24px_rgba(31,111,80,0.07)] border border-[#1F6F50]/10 p-5 sm:p-6 flex flex-col">
          {/* Receipt Header */}
          <div className="flex items-center justify-between pb-3 border-b border-dashed border-gray-200 mb-4">
            <div className="flex items-center gap-2">
              <Receipt className="w-5 h-5 text-[#1F6F50]" />
              <h2 className="text-lg font-bold text-gray-900">Your Bill</h2>
            </div>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-[#EAF4EF] text-[#1F6F50]">
              {bill.items.length} {bill.items.length === 1 ? "item" : "items"}
            </span>
          </div>

          {/* Unlinked Questions */}
          {(() => {
            const linkedIds = new Set(
              bill.items.filter((i) => i.status === "pending" && i.question_id).map((i) => i.question_id),
            );
            const unlinked = (bill.questions || []).filter((q) => !linkedIds.has(q.id));
            if (unlinked.length === 0) return null;
            return (
              <div className="mb-4 space-y-3">
                {unlinked.map((q, qi) => (
                  <div
                    key={q.id || qi}
                    className="bg-[#FFF7D6] border border-[#F2B705] rounded-2xl p-4 vf-row-in"
                  >
                    <p className="font-semibold text-gray-900 text-sm mb-2 flex items-center gap-1.5">
                      <HelpCircle className="w-4 h-4 text-[#1F6F50]" />
                      {q.text}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {q.options.map((opt, oi) => {
                        const optLabel = typeof opt === "string" ? opt : opt.name;
                        return (
                          <button
                            key={opt.product_id ? `${opt.product_id}-${oi}` : oi}
                            type="button"
                            onClick={() => handleOptionClick(q.id, optLabel)}
                            disabled={loading}
                            className="px-3.5 py-1.5 rounded-full bg-white hover:bg-[#1F6F50] hover:text-white border border-[#1F6F50]/30 text-[#1F6F50] text-xs font-bold transition-colors disabled:opacity-50"
                          >
                            {optLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Unknown Items — Soft Red */}
          {bill.unknown && bill.unknown.length > 0 && (
            <div className="mb-4 space-y-2">
              {bill.unknown.map((item, ui) => (
                <div
                  key={ui}
                  className="flex items-center justify-between bg-red-50 border border-red-200 rounded-2xl px-4 py-3 vf-row-in"
                >
                  <div className="flex items-center gap-2">
                    <Flag className="w-4 h-4 text-red-500 shrink-0" />
                    <span className="text-sm font-medium text-red-800">
                      Not found: &ldquo;{item}&rdquo;
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeUnknown(ui)}
                    className="text-xs font-semibold text-red-700 hover:text-red-950 bg-red-100 hover:bg-red-200 px-2.5 py-1 rounded-xl transition-colors"
                  >
                    Dismiss
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Receipt Table */}
          <div className="overflow-x-auto border border-gray-200/80 rounded-2xl">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#FFF9EF] border-b border-dashed border-gray-200 text-xs font-semibold text-gray-500 uppercase tracking-wider">
                  <th className="py-3 px-4">Item</th>
                  <th className="py-3 px-2 text-center">Qty</th>
                  <th className="py-3 px-3 text-right">Price</th>
                  <th className="py-3 px-3 text-right">Total</th>
                  <th className="py-3 px-2 w-8"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-dashed divide-gray-200 text-sm">
                {bill.items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-14 px-4 text-center text-gray-400">
                      <Receipt className="w-10 h-10 mx-auto mb-2 text-gray-300" />
                      <p className="font-semibold text-gray-500">Your receipt is empty</p>
                      <p className="text-xs mt-1">Speak or type items to build your bill.</p>
                    </td>
                  </tr>
                ) : (
                  bill.items.map((item, idx) => {
                    const isPending = item.status === "pending";
                    const linkedQ = isPending
                      ? (bill.questions || []).find((q) => q.id === item.question_id)
                      : null;

                    if (isPending) {
                      const currentActiveQId =
                        activeQuestionId || (bill.questions?.[0]?.id ?? null);
                      const isActivePending =
                        Boolean(currentActiveQId) && item.question_id === currentActiveQId;

                      return (
                        <tr
                          key={`pending-${item.question_id || idx}`}
                          className={`vf-row-in transition-all ${
                            isActivePending
                              ? "bg-[#FFF7D6] ring-2 ring-inset ring-[#F2B705]"
                              : "bg-[#FFF7D6]/60"
                          }`}
                        >
                          <td colSpan={4} className="py-3.5 px-4">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded-full ${
                                  isActivePending
                                    ? "bg-[#F2B705] text-gray-900"
                                    : "bg-amber-200 text-amber-900"
                                }`}
                              >
                                {isActivePending ? "Asking now" : "Choose"}
                              </span>
                              <span className="font-bold text-gray-900">
                                {item.spoken_name || item.name}
                              </span>
                              <span className="text-xs text-gray-600">
                                ({item.qty} {item.unit})
                              </span>
                            </div>
                            {linkedQ && linkedQ.options && (
                              <div className="flex flex-wrap gap-1.5 mt-2.5">
                                {linkedQ.options.map((opt, oi) => {
                                  const optLabel = typeof opt === "string" ? opt : opt.name;
                                  return (
                                    <button
                                      key={opt.product_id ? `${opt.product_id}-${oi}` : oi}
                                      type="button"
                                      onClick={() => handleOptionClick(linkedQ.id, optLabel)}
                                      disabled={loading}
                                      className="px-3 py-1 rounded-full bg-white hover:bg-[#1F6F50] hover:text-white border border-[#1F6F50]/30 text-[#1F6F50] text-xs font-bold transition-colors disabled:opacity-50"
                                    >
                                      {optLabel}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-2 text-center align-top">
                            <button
                              type="button"
                              onClick={() => removeItem(idx)}
                              title="Remove"
                              className="text-gray-400 hover:text-red-600 transition-colors p-1"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    }

                    const flashKey = item.product_id ?? `p-${item.question_id || idx}`;
                    const flashTs = flashedMap[flashKey];

                    return (
                      <tr
                        key={`${flashKey}-${flashTs || 0}`}
                        className={`vf-row-in ${flashTs ? "vf-row-flash" : ""}`}
                      >
                        <td className="py-3 px-4 font-semibold text-gray-900">
                          {item.name}
                          <span className="block text-xs font-normal text-gray-400 mt-0.5">
                            per {item.unit}
                          </span>
                        </td>
                        <td className="py-3 px-2 text-center">
                          <div className="inline-flex items-center gap-1 bg-[#FFF9EF] border border-gray-200 rounded-xl p-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                adjustQty(
                                  item.product_id,
                                  item.unit === "piece" || item.unit === "pack" ? -1 : -0.5,
                                )
                              }
                              className="w-6 h-6 rounded-lg hover:bg-white text-gray-700 flex items-center justify-center transition-colors"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </button>
                            <span className="text-xs font-bold px-1.5 min-w-[3.25rem] text-center">
                              {item.qty} <span className="text-gray-400 font-normal">{item.unit}</span>
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                adjustQty(
                                  item.product_id,
                                  item.unit === "piece" || item.unit === "pack" ? 1 : 0.5,
                                )
                              }
                              className="w-6 h-6 rounded-lg hover:bg-white text-gray-700 flex items-center justify-center transition-colors"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right text-gray-600 tabular-nums">
                          {formatINR(item.unit_price)}
                        </td>
                        <td className="py-3 px-3 text-right font-bold text-gray-900 tabular-nums">
                          {formatINR(item.line_total)}
                        </td>
                        <td className="py-3 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => removeItem(idx)}
                            title="Remove"
                            className="text-gray-400 hover:text-red-600 transition-colors p-1"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Grand Total */}
          <div className="mt-5 pt-4 border-t-2 border-dashed border-gray-200 flex items-center justify-between">
            <span className="text-base sm:text-lg font-bold text-gray-700">Grand Total</span>
            <span
              key={totalKey}
              className="text-2xl sm:text-3xl font-extrabold text-[#1F6F50] tabular-nums vf-pulse-total"
            >
              {formatINR(bill.total)}
            </span>
          </div>

          {/* Order Success Card */}
          {confirmedOrder && (
            <div className="mt-5 bg-[#EAF4EF] border border-[#1F6F50]/30 rounded-2xl p-5 vf-row-in">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-7 h-7 text-[#1F6F50] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-lg font-extrabold text-[#1F6F50]">
                      Order #{confirmedOrder.id} Confirmed!
                    </p>
                    <p className="text-sm text-gray-700 mt-1">
                      Total <strong className="text-gray-900">{formatINR(confirmedOrder.total)}</strong>{" "}
                      · {confirmedOrder.payment_method === "upi" ? "UPI" : "Cash"} ·{" "}
                      <span className="font-semibold text-[#1F6F50]">{confirmedOrder.status}</span>
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setConfirmedOrder(null)}
                  className="text-xs font-bold text-[#1F6F50] hover:bg-[#1F6F50]/10 bg-white px-3 py-1.5 rounded-xl border border-[#1F6F50]/20"
                >
                  New order
                </button>
              </div>
            </div>
          )}

          {confirmError && (
            <div className="mt-4 bg-red-50 border border-red-200 text-red-700 text-xs font-medium rounded-2xl p-3">
              {confirmError}
            </div>
          )}

          {/* Cash / UPI Toggle & Green Confirm Button */}
          {bill.items.length > 0 && (
            <div className="mt-5 pt-4 border-t border-gray-100 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Payment
                </span>
                <div className="inline-flex bg-[#FFF9EF] p-1 rounded-2xl border border-gray-200">
                  {[
                    { id: "cash", label: "Cash", Icon: Banknote },
                    { id: "upi", label: "UPI", Icon: Smartphone },
                  ].map(({ id, label, Icon }) => {
                    const active = paymentMethod === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setPaymentMethod(id)}
                        disabled={confirming}
                        className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition-all ${
                          active
                            ? "bg-[#1F6F50] text-white shadow-sm"
                            : "text-gray-600 hover:text-gray-900"
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {(() => {
                const pendingItems = bill.items.filter((i) => i.status === "pending");
                const hasUnknown =
                  (bill.unknown && bill.unknown.length > 0) ||
                  bill.items.some((i) => i.status === "unknown");
                const blocked = pendingItems.length > 0 || hasUnknown;
                const names = pendingItems.map((i) => i.spoken_name || i.name);
                const hint =
                  pendingItems.length > 0
                    ? `Please choose ${names.join(" and ")} first`
                    : hasUnknown
                      ? "Please dismiss unknown items first"
                      : "";

                return (
                  <>
                    {hint && (
                      <p className="text-xs font-semibold text-gray-800 bg-[#FFF7D6] border border-[#F2B705]/60 rounded-xl px-3 py-2 text-center">
                        {hint}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={handleConfirmOrder}
                      disabled={confirming || loading || blocked}
                      className="w-full py-4 rounded-2xl bg-[#1F6F50] hover:bg-[#18583F] text-white font-bold text-lg shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {confirming ? "Confirming…" : `Confirm Order · ${formatINR(bill.total)}`}
                    </button>
                  </>
                );
              })()}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
