// The parent owns the analysis graph. Send hints only, never a skip decision.
use kernal_api::async_engine::{unbounded_channel, RecvTimeoutError};
use std::{
    env,
    io::{self, Read, Write},
    path::Path,
    sync::Arc,
};
use zccache_watcher::{IgnoreFilter, NotifyWatcher, SettleBuffer, SettledEvent};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // EOF also stops an idle helper if the parent crashes or receives SIGINT.
    std::thread::spawn(|| {
        let _ = io::stdin().read(&mut [0]);
        std::process::exit(0);
    });
    let ignore = IgnoreFilter::new(vec![".git".into(), "__pycache__".into()]);
    let (mut watcher, events) = NotifyWatcher::new(Arc::new(ignore))?;
    for root in env::args_os().skip(1) {
        watcher.watch_recursive(Path::new(&root))?;
    }
    let (tx, mut batches) = unbounded_channel();
    tokio::spawn(async move {
        SettleBuffer::new(std::time::Duration::from_millis(20))
            .run(events, tx)
            .await
    });
    let mut out = io::BufWriter::new(io::stdout().lock());
    writeln!(out, "[]")?;
    out.flush()?;
    loop {
        let batch = match batches
            .recv_within(std::time::Duration::from_secs(60))
            .await
        {
            Ok(batch) => batch,
            Err(RecvTimeoutError::TimedOut) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let SettledEvent::Batch { changed, .. } = batch else {
            return Err("watch overflow".into());
        };
        // Chokidar remains responsible for membership and configuration.
        let edits: Vec<_> = changed
            .iter()
            .map(|p| p.as_path())
            .filter(|p| {
                matches!(
                    p.extension().and_then(|ext| ext.to_str()),
                    Some("py" | "pyi" | "pyw")
                )
            })
            .collect();
        if !edits.is_empty() {
            serde_json::to_writer(&mut out, &edits)?;
            writeln!(out)?;
            out.flush()?;
        }
    }
    Ok(())
}
