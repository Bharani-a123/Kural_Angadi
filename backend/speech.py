"""Sarvam AI Speech-to-Text integration.

Calls https://api.sarvam.ai/speech-to-text with the saaras:v4 model.
Returns the transcript string on success, raises on error.
"""

import base64
import os

import httpx

SARVAM_API_URL = "https://api.sarvam.ai/speech-to-text"
SARVAM_MODEL = "saaras:v4"
SARVAM_TTS_URL = "https://api.sarvam.ai/text-to-speech"
SARVAM_TTS_MODEL = "bulbul:v3"
SARVAM_TTS_SPEAKER = "priya"
SARVAM_TIMEOUT = 15.0  # seconds


class SarvamKeyMissing(Exception):
    """SARVAM_API_KEY is not configured."""


class SarvamTranscriptionError(Exception):
    """Sarvam API returned a non-200 response."""

    def __init__(self, status_code: int, detail: str):
        self.status_code = status_code
        self.detail = detail
        super().__init__(f"Sarvam API error {status_code}: {detail}")


def sarvam_available() -> bool:
    """Return True when SARVAM_API_KEY is configured."""
    return bool(os.environ.get("SARVAM_API_KEY", "").strip())


async def transcribe_with_language(
    audio_bytes: bytes,
    filename: str = "audio.webm",
    language_code: str | None = None,
) -> tuple[str, str]:
    """Send audio to Sarvam STT and return (transcript, language_code)."""
    api_key = os.environ.get("SARVAM_API_KEY", "").strip()
    if not api_key:
        raise SarvamKeyMissing("SARVAM_API_KEY is not set")

    # Determine MIME type from filename extension
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "webm"
    mime_map = {
        "webm": "audio/webm",
        "wav": "audio/wav",
        "mp3": "audio/mpeg",
        "ogg": "audio/ogg",
        "m4a": "audio/mp4",
        "flac": "audio/flac",
    }
    mime = mime_map.get(ext, "audio/webm")

    form_fields = {"model": SARVAM_MODEL, "mode": "transcribe"}
    if language_code in {"ta-IN", "ml-IN", "hi-IN", "en-IN"}:
        form_fields["language_code"] = language_code

    async with httpx.AsyncClient(timeout=SARVAM_TIMEOUT) as client:
        resp = await client.post(
            SARVAM_API_URL,
            headers={"api-subscription-key": api_key},
            data=form_fields,
            files={"file": (filename, audio_bytes, mime)},
        )

    if resp.status_code != 200:
        detail = resp.text[:300]
        raise SarvamTranscriptionError(resp.status_code, detail)

    data = resp.json()
    transcript = data.get("transcript", "")
    lang = data.get("language_code") or language_code or "en-IN"
    if lang not in {"ta-IN", "ml-IN", "hi-IN", "en-IN"}:
        lang = language_code if language_code in {"ta-IN", "ml-IN", "hi-IN", "en-IN"} else "en-IN"
    return transcript, lang


async def transcribe(audio_bytes: bytes, filename: str = "audio.webm") -> str:
    """Send audio to Sarvam STT and return the transcript text."""
    transcript, _ = await transcribe_with_language(audio_bytes, filename=filename)
    return transcript


async def synthesize_speech(text: str, language: str = "en-IN") -> bytes:
    """Convert text to WAV audio bytes via Sarvam AI Bulbul TTS."""
    api_key = os.environ.get("SARVAM_API_KEY", "").strip()
    if not api_key:
        raise SarvamKeyMissing("SARVAM_API_KEY is not set")

    clean_text = text.strip()[:2500]
    if not clean_text:
        raise ValueError("Text cannot be empty")

    lang_code = language if language in {"ta-IN", "ml-IN", "hi-IN", "en-IN"} else "en-IN"

    async with httpx.AsyncClient(timeout=SARVAM_TIMEOUT) as client:
        resp = await client.post(
            SARVAM_TTS_URL,
            headers={
                "api-subscription-key": api_key,
                "Content-Type": "application/json",
            },
            json={
                "text": clean_text,
                "language_code": lang_code,
                "model": SARVAM_TTS_MODEL,
                "speaker": SARVAM_TTS_SPEAKER,
            },
        )

    if resp.status_code != 200:
        raise SarvamTranscriptionError(resp.status_code, resp.text[:300])

    data = resp.json()
    audios = data.get("audios") or []
    if not audios:
        raise SarvamTranscriptionError(502, "Sarvam TTS returned no audio")

    return base64.b64decode(audios[0])
