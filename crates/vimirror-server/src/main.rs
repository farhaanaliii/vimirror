use std::process::ExitCode;

use vimirror_server::{install_ctrl_c_handler, parse_args, CliAction, Server, USAGE};

fn main() -> ExitCode {
    let action = match parse_args(std::env::args().skip(1)) {
        Ok(action) => action,
        Err(message) => {
            eprintln!("vimirror-server: {message}");
            eprint!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    match action {
        CliAction::Help => {
            print!("{USAGE}");
            ExitCode::SUCCESS
        }
        CliAction::Version => {
            println!("vimirror-server {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        CliAction::Run(config) => run(config),
    }
}

fn run(config: vimirror_server::Config) -> ExitCode {
    install_ctrl_c_handler();

    let server = match Server::bind(config) {
        Ok(server) => server,
        Err(error) => {
            eprintln!("vimirror-server: could not bind: {error}");
            return ExitCode::FAILURE;
        }
    };

    match server.local_addr() {
        Ok(address) => {
            println!("vimirror-server listening on http://{address} (ws://{address}/ws)")
        }
        Err(error) => {
            eprintln!("vimirror-server: could not read local address: {error}");
            return ExitCode::FAILURE;
        }
    }

    match server.run() {
        Ok(()) => {
            println!("vimirror-server stopped");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("vimirror-server: {error}");
            ExitCode::FAILURE
        }
    }
}
