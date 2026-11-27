use std::path::PathBuf;

const MESSAGE_SEARCH_REINDEX_COMMAND: &str = "message-search-reindex";

#[derive(Clone, Debug, Eq, PartialEq)]
enum BackendCommand {
    MessageSearchReindex,
    ExportApiSchemas(PathBuf),
}

fn read_command() -> Option<BackendCommand> {
    let mut args = std::env::args().skip(1);
    let command = args.next()?;

    match command.as_str() {
        MESSAGE_SEARCH_REINDEX_COMMAND => {
            if args.next().is_some() {
                panic!("backend commands do not accept extra arguments");
            }
            Some(BackendCommand::MessageSearchReindex)
        }
        "--export-api-schemas" => {
            let directory = args
                .next()
                .map(PathBuf::from)
                .expect("--export-api-schemas requires exactly one directory argument");
            if args.next().is_some() {
                panic!("--export-api-schemas requires exactly one directory argument");
            }
            Some(BackendCommand::ExportApiSchemas(directory))
        }
        _ => panic!("unknown backend command: {command}"),
    }
}

#[tokio::main]
async fn main() {
    dotenvy::dotenv().ok();

    match read_command() {
        Some(BackendCommand::ExportApiSchemas(directory)) => {
            if let Err(error) = wetty_chat_backend::export_api_schemas(&directory) {
                eprintln!("failed to export API schemas: {error}");
                std::process::exit(1);
            }
        }
        Some(BackendCommand::MessageSearchReindex) => {
            if let Err(error) = wetty_chat_backend::run_message_search_reindex_from_env().await {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        None => wetty_chat_backend::serve().await,
    }
}
