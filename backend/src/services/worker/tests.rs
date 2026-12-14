use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tokio::sync::mpsc;

#[tokio::test]
async fn supervisor_restarts_after_panic() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let worker_attempts = attempts.clone();
    let (done_tx, mut done_rx) = mpsc::channel::<usize>(1);

    tokio::spawn(async move {
        supervise_worker("test worker", Duration::from_millis(1), move || {
            let worker_attempts = worker_attempts.clone();
            let done_tx = done_tx.clone();
            async move {
                let attempt = worker_attempts.fetch_add(1, Ordering::SeqCst) + 1;
                if attempt == 1 {
                    panic!("boom");
                }
                done_tx.send(attempt).await.unwrap();
            }
        })
        .await;
    });

    let attempt = tokio::time::timeout(Duration::from_secs(1), done_rx.recv())
        .await
        .expect("supervisor should finish the restarted attempt")
        .expect("channel should receive attempt number");
    assert_eq!(attempt, 2);
}
