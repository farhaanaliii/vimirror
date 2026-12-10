; ViMirror Windows installer.
; Build with Inno Setup 6: iscc /DAppVersion=0.1.0 /DStageDir=..\dist\windows-stage installer\vimirror.iss
; StageDir must contain vimirror-manager.exe, vimirror-server.exe, web\, data\vimirror-extension.zip, README.md, LICENSE.

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef StageDir
  #define StageDir "..\dist\windows-stage"
#endif

#define AppName "ViMirror"
#define AppPublisher "ftoolz.org"
#define AppExeName "vimirror-manager.exe"

[Setup]
AppId={{7B3E4D2A-9C41-4E6B-8F2D-5A1C0E9B3D44}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\ViMirror
DefaultGroupName=ViMirror
DisableProgramGroupPage=yes
LicenseFile={#StageDir}\LICENSE
OutputDir=..\dist
OutputBaseFilename=vimirror-setup-{#AppVersion}
SetupIconFile=..\assets\app-icon.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut for ViMirror Manager"; GroupDescription: "Shortcuts:"; Flags: unchecked

[Files]
Source: "{#StageDir}\vimirror-manager.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\vimirror-server.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\web\*"; DestDir: "{app}\web"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\data\vimirror-extension.zip"; DestDir: "{app}\data"; Flags: ignoreversion
Source: "{#StageDir}\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\ViMirror Manager"; Filename: "{app}\{#AppExeName}"
Name: "{group}\Uninstall ViMirror"; Filename: "{uninstallexe}"
Name: "{autodesktop}\ViMirror Manager"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Launch ViMirror Manager"; Flags: nowait postinstall skipifsilent
