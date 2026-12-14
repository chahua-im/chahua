use super::*;

#[test]
fn audio_transcode_metrics_render_expected_values() {
    let registry = Registry::new();
    let metrics = AudioTranscodeMetrics::new(&registry);
    metrics.record_source("audio/ogg");
    metrics.record_job("failure", 1.5);

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains("audio_transcode_source_total{content_type=\"audio/ogg\"} 1"));
    assert!(rendered.contains("audio_transcode_jobs_total{result=\"failure\"} 1"));
    assert!(rendered.contains("audio_transcode_job_duration_seconds_sum{result=\"failure\"} 1.5"));
}

#[test]
fn audio_transcode_source_metric_normalizes_content_type() {
    let registry = Registry::new();
    let metrics = AudioTranscodeMetrics::new(&registry);

    metrics.record_source("Audio/Ogg;codecs=opus");
    metrics.record_source("audio/x-custom-thing");

    let rendered = crate::metrics::encode(&registry).expect("metrics should render");
    assert!(rendered.contains("audio_transcode_source_total{content_type=\"audio/ogg\"} 1"));
    assert!(rendered.contains("audio_transcode_source_total{content_type=\"other\"} 1"));
}
