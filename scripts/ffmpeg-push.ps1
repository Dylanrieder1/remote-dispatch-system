param(
    [Parameter(Mandatory=$true)]
    [string]$RtmpUrl,
    [int]$DurationSec = 0
)

# 无摄像头时使用 FFmpeg 推送虚拟音视频测试流到 SRS（经 rtmp_to_rtc 自动转为 WebRTC WHEP 播放）
# 用法示例：
#   .\scripts\ffmpeg-push.ps1 -RtmpUrl "rtmp://127.0.0.1:1935/live/f_abc123_def456?token=xxxx"
#   .\scripts\ffmpeg-push.ps1 -RtmpUrl "rtmp://127.0.0.1:1935/live/f_abc123_def456?token=xxxx" -DurationSec 20

$argsList = @(
    "-re",
    "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000"
)

if ($DurationSec -gt 0) {
    $argsList += @("-t", "$DurationSec")
}

$argsList += @(
    "-c:v", "libx264",
    "-profile:v", "baseline",
    "-preset", "veryfast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-g", "50",
    "-c:a", "aac",
    "-ar", "48000",
    "-b:a", "96k",
    "-f", "flv",
    $RtmpUrl
)

Write-Host "[ffmpeg-push] Pushing virtual test stream to: $RtmpUrl" -ForegroundColor Cyan
& ffmpeg @argsList
