"""Sarvam AI Speech-to-Text integration.

Calls https://api.sarvam.ai/speech-to-text with the saaras:v4 model.
Returns the transcript string on success, raises on error.
"""

import os

import httpx

SARVAM_API_URL = "https://api.sarvam.ai/speech-to-text"
SARVAM_MODEL = "saaras:v4"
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


async def transcribe(audio_bytes: bytes, filename: str = "audio.webm") -> str:
    """Send audio to Sarvam STT and return the transcript text.

    Args:
        audio_bytes: Raw audio file bytes (webm, wav, mp3, etc.).
        filename: Original filename for the multipart upload.

    Returns:
        Transcript string.

    Raises:
        SarvamKeyMissing: If SARVAM_API_KEY is not set.
        SarvamTranscriptionError: If the API returns a non-200 status.
    """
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

    async with httpx.AsyncClient(timeout=SARVAM_TIMEOUT) as client:
        resp = await client.post(
            SARVAM_API_URL,
            headers={"api-subscription-key": api_key},
            data={"model": SARVAM_MODEL, "mode": "transcribe"},
            files={"file": (filename, audio_bytes, mime)},
        )

    if resp.status_code != 200:
        detail = resp.text[:300]
        raise SarvamTranscriptionError(resp.status_code, detail)

    data = resp.json()
    return data.get("transcript", "")
